import { beforeEach,afterEach,it,expect,vi } from 'vitest'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { Readable } from 'node:stream'
import { EventEmitter } from 'node:events'

const state=vi.hoisted(()=>({root:'',quant:'4-UD-Q3_K_XL',urls:[] as string[]}))
vi.mock('electron',()=>({BrowserWindow:class{}}))
vi.mock('../electron/data-dir',()=>({appDataRoot:()=>state.root}))
vi.mock('../electron/config',()=>({get:(k:string)=>k==='lastQuant'?state.quant:undefined,set:(_k:string,v:string)=>{state.quant=v}}))
vi.mock('https',()=>({default:{get:(url:string,_options:any,callback:any)=>{
  state.urls.push(url)
  const q2=state.quant==='27-UD-Q2_K_XL'
  const first=q2?'Qwen3.8-27B-UD-Q2_K_XL.gguf':'UD-Q3_K_XL/Qwen4-35B-A3B-UD-Q3_K_XL-00001-of-00002.gguf'
  const second=first.replace('00001-of','00002-of')
  const lfs={sha256:'a65f0b331000c3bb203cd8580c83db7f0c63d0176cfa0ed2985eb113933d38cf'}
  const payload=url.includes('/api/models/')?JSON.stringify({sha:'a'.repeat(40),siblings:q2?[{rfilename:first,size:10,lfs}]:[{rfilename:first,size:10,lfs},{rfilename:second,size:10,lfs}]}):'GGUF_PART!'
  queueMicrotask(()=>{
    const response:any=Readable.from([Buffer.from(payload)])
    response.statusCode=200;response.complete=true;response.headers={'content-length':String(Buffer.byteLength(payload))}
    callback(response)
  })
  return new EventEmitter()
}}}))

beforeEach(()=>{vi.resetModules();state.root=fs.mkdtempSync(path.join(os.tmpdir(),'model-download-'));state.quant='4-UD-Q3_K_XL';state.urls=[]})
afterEach(()=>fs.rmSync(state.root,{recursive:true,force:true}))

it('downloads every shard from one pinned revision and only then considers the model installed',async()=>{
  // Ten-byte fixture parts, never real model weights.
  const model=await import('../electron/model-manager')
  const send=vi.fn(),win:any={isDestroyed:()=>false,webContents:{isDestroyed:()=>false,send}}
  const result=await model.download(win)
  expect(result).toContain('00001-of-00002.gguf')
  expect(state.urls.filter(u=>u.includes('/resolve/'))).toHaveLength(2)
  expect(state.urls.filter(u=>u.includes('/resolve/')).every(u=>u.includes('/resolve/'+'a'.repeat(40)+'/'))).toBe(true)
  expect(model.getModelPath()).toBe(result)
  expect(send.mock.calls.at(-1)?.[1]).toMatchObject({percent:100})
  const second=result.replace('00001-of','00002-of')
  fs.rmSync(second)
  expect(model.isDownloaded()).toBe(false);expect(model.getModelPath()).toBeNull()
  await model.download(win)
  expect(state.urls.filter(u=>u.includes('/resolve/'))).toHaveLength(3)
  expect(model.isDownloaded()).toBe(true)
})

it.each(['36-UD-Q3_K_XL','9B-UD-Q3_K_XL'])('does not launch or download another family for retired selection %s',async quant=>{
  state.quant=quant
  const model=await import('../electron/model-manager')
  fs.mkdirSync(model.modelsDir(),{recursive:true})
  fs.writeFileSync(path.join(model.modelsDir(),'Qwen3.8-27B-UD-Q3_K_XL.gguf'),'existing unrelated model')
  expect(model.getModelPath()).toBeNull()
  await expect(model.download({} as any)).rejects.toThrow('больше не входит в каталог')
  expect(state.urls).toEqual([])
})
it('downloads an explicitly selected 27B Q2 artifact without checking inference memory or substituting another quant',async()=>{
 const model=await import('../electron/model-manager')
 model.setSelectedQuant('27-UD-Q2_K_XL')
 const send=vi.fn(),win:any={isDestroyed:()=>false,webContents:{isDestroyed:()=>false,send}}
 const file=await model.download(win)
 expect(path.basename(file)).toBe('Qwen3.8-27B-UD-Q2_K_XL.gguf')
 expect(model.getSelectedQuant()).toBe('27-UD-Q2_K_XL')
 expect(state.urls.filter(u=>u.includes('/resolve/'))).toHaveLength(1)
 expect(state.urls.every(u=>u.includes('Qwen3.8-27B-GGUF'))).toBe(true)
 expect(model.isDownloaded()).toBe(true)
})

it('rejects truncated legacy shards even when both names and headers exist',async()=>{
  const model=await import('../electron/model-manager')
  for(const n of [1,2]) fs.writeFileSync(path.join(model.modelsDir(),`Qwen4-35B-A3B-UD-Q3_K_XL-0000${n}-of-00002.gguf`),'GGUF_PART!')
  expect(model.getModelPath()).toBeNull()
})

it('promotes a complete .part offline from the pinned manifest and repairs only the damaged shard',async()=>{
  const model=await import('../electron/model-manager')
  const win:any={isDestroyed:()=>true}
  const first=path.join(model.modelsDir(),'Qwen4-35B-A3B-UD-Q3_K_XL-00001-of-00002.gguf')
  fs.writeFileSync(first+'.part','GGUF_PART!')
  await model.download(win)
  expect(state.urls.filter(u=>u.includes('/resolve/'))).toHaveLength(1)
  expect(model.isDownloaded()).toBe(true)
  fs.writeFileSync(first,'GGUF_FAKE!')
  fs.utimesSync(first,new Date(0),new Date(0))
  expect(model.isDownloaded()).toBe(false)
  await model.download(win)
  expect(state.urls.filter(u=>u.includes('/resolve/'))).toHaveLength(2)
  expect(fs.readFileSync(first,'utf8')).toBe('GGUF_PART!')
  expect(model.getModelPath()).toBe(first)
})
