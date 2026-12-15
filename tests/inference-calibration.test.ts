import {afterEach,expect,it} from 'vitest'
import fs from 'node:fs'
import path from 'node:path'
import os from 'node:os'
import {inferenceCalibration, type TuningPlan} from '../electron/inference-calibration'
const diskPlan:TuningPlan={parameter:'batch',initial:512,disk:true}
function calibration(dir:string,key:string,plan=diskPlan){return inferenceCalibration(dir,key,plan)}

const dirs:string[]=[]
function temp(){
 const root=fs.mkdtempSync(path.join(os.tmpdir(),'oca tuning-'))
 dirs.push(root)
 return root
}
afterEach(()=>{for(const root of dirs.splice(0))fs.rmSync(root,{recursive:true,force:true})})

function session(root:string,prompt:number,decode=40,count=6,plan=diskPlan){
 const p=calibration(root,'test',plan)
 p.observe('do not save any prompt text')
 for(let i=0;i<count;i++){
   p.observe('slot print_timing: prompt eval time = '+(4096000/prompt)+' ms /  4096 tokens')
   p.observe('slot print_timing:        eval time = '+(128000/decode)+' ms /   128 tokens')
 }
 p.finish()
 return p.value
}
it('learns only from warm, sufficiently long requests, without retaining content',()=>{
 const dir=temp()
 expect(session(dir,80,40,5)).toBe(512)
 expect(fs.existsSync(path.join(dir,'inference-profiles'))).toBe(false)
 expect(session(dir,80)).toBe(512)
 expect(session(dir,110)).toBe(256)
 expect(calibration(dir,'test')).toMatchObject({value:256,reason:'measured'})
 expect(calibration(dir,'other-device').value).toBe(512)
 const json=JSON.parse(fs.readFileSync(path.join(dir,'inference-profiles/test.json'),'utf8'))
 expect(json).toEqual({baseline:{prompt:80,decode:40,input:4096,output:128},trial:{prompt:110,decode:40,input:4096,output:128}})
})
it.each([[90,40,6],[150,23,6],[150,40,2]])('returns to default after a marginal, slower or inconclusive trial %i %i %i',(speed,decode,n)=>{
 const dir=temp()
 session(dir,85)
 expect(session(dir,speed,decode,n)).toBe(256)
 expect(calibration(dir,'test').value).toBe(512)
})
it('keeps fast defaults and ignores broken calibration data',()=>{
 const dir=temp()
 session(dir,175)
 expect(calibration(dir,'test').value).toBe(512)
 fs.writeFileSync(path.join(dir,'inference-profiles/test.json'),'{bad')
 expect(calibration(dir,'test').value).toBe(512)
})

it.each([128,256,512])('compares GPU batches below the planned ceiling %i',initial=>{
 const dir=temp(),plan:TuningPlan={parameter:'batch',initial,disk:false}
 expect(session(dir,250,20,6,plan)).toBe(initial)
 expect(session(dir,320,20,6,plan)).toBe(initial/2)
 expect(calibration(dir,'test',plan)).toMatchObject({value:initial/2,reason:'measured'})
})
it('rejects better prefill if slow generation cancels the gain',()=>{
 const dir=temp(),plan:TuningPlan={parameter:'batch',initial:128,disk:false}
 session(dir,400,2,6,plan)
 session(dir,500,1.9,6,plan)
 expect(calibration(dir,'test',plan).value).toBe(128)
})
it('can reduce CPU threads when a measured decode gain outweighs slower prompt processing',()=>{
 const dir=temp(),plan:TuningPlan={parameter:'threads',initial:8,disk:false}
 expect(session(dir,100,3,6,plan)).toBe(8)
 expect(session(dir,98,5,6,plan)).toBe(6)
 expect(calibration(dir,'test',plan)).toMatchObject({value:6,reason:'measured'})
})
it('does not credit a workload change as an optimization',()=>{
 const dir=temp()
 session(dir,80)
 const trial=calibration(dir,'test')
 for(let i=0;i<6;i++){
   trial.observe('prompt eval time = 40000 ms / 16384 tokens')
   trial.observe('eval time = 1000 ms / 128 tokens')
 }
 trial.finish()
 expect(calibration(dir,'test').value).toBe(512)
})

it('calibrates warm cached turns separately from long prefills',()=>{
 const dir=temp()
 const run=(n:number,speed:number)=>{
   const p=calibration(dir,'cached')
   for(let i=0;i<6;i++){
     p.observe('prompt eval time = '+(1000*n/speed)+' ms / '+n+' tokens')
     p.observe('eval time = 3000 ms / 128 tokens')
   }
   p.finish()
   return p.value
 }
 expect(run(256,30)).toBe(512)
 expect(run(1024,60)).toBe(512)
 expect(run(1024,110)).toBe(256)
 expect(calibration(dir,'cached')).toMatchObject({value:256,reason:'measured'})
})
