import { automaticContext } from "../model-selection"
import { afterEach, expect, it, vi } from 'vitest'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { readGGUFHeader } from '../electron/gguf'
import { readQwen4MemoryProfile } from '../electron/model-memory'
import { computeOptimalArgs, evaluateVariants, loadModelArch } from '../electron/resources'

const roots: string[] = []
const u32=(n:number)=>{const b=Buffer.alloc(4);b.writeUInt32LE(n);return b}
const u64=(n:number)=>{const b=Buffer.alloc(8);b.writeBigUInt64LE(BigInt(n));return b}
const str=(s:string)=>Buffer.concat([u64(Buffer.byteLength(s)),Buffer.from(s)])
const MiB=1048576
function fixture() {
  const root=fs.mkdtempSync(path.join(os.tmpdir(),'qwen4-memory-'));roots.push(root)
  // Virtual payload lengths keep this test cheap on Windows too: NTFS need not
  // create a sparse file when ftruncate extends it by tens of GB.
  const sizes=new Map<string,number>(), stat=fs.statSync, fstat=fs.fstatSync
  const sized=(s:fs.Stats)=>{const n=sizes.get(`${s.dev}:${s.ino}`);if(n!==undefined)s.size=n;return s}
  vi.spyOn(fs,'statSync').mockImplementation(((...args:any[])=>sized((stat as any)(...args))) as typeof fs.statSync)
  vi.spyOn(fs,'fstatSync').mockImplementation(((...args:any[])=>sized((fstat as any)(...args))) as typeof fs.fstatSync)
  const names=[1,2].map(n=>path.join(root,`Qwen4-35B-A3B-UD-Q3_K_XL-0000${n}-of-00002.gguf`))
  for(let i=0;i<2;i++){
    const metadata:Record<string,string|number>={'general.architecture':'qwen4exp','general.name':'Qwen4-35B-A3B','qwen4exp.block_count':40,'qwen4exp.context_length':1048576,'qwen4exp.full_attention_interval':4,'qwen4exp.attention.head_count_kv':2,'qwen4exp.attention.key_length':256,'split.no':i,'split.count':2}
    if (i > 0) for (const key of Object.keys(metadata)) if (!key.startsWith('split.')) delete metadata[key]
    const tensors=i===0?[...Array.from({length:40},(_,n)=>({name:`blk.${n}.ffn_up_exps.weight`,size:450*MiB})),{name:'output.weight',size:500*MiB}]:[{name:'per_layer_token_embd.weight',size:11000*MiB}]
    let offset=0
    const entries=tensors.map(t=>{const b=Buffer.concat([str(t.name),u32(1),u64(32),u32(0),u64(offset)]);offset+=t.size;return b})
    const kv=Object.entries(metadata).map(([k,v])=>Buffer.concat([str(k),u32(typeof v==='string'?8:4),typeof v==='string'?str(v):u32(v)]))
    const header=Buffer.concat([u32(0x46554747),u32(3),u64(tensors.length),u64(kv.length),...kv,...entries])
    fs.writeFileSync(names[i],header)
    const s=stat(names[i]);sizes.set(`${s.dev}:${s.ino}`,Math.ceil(header.length/32)*32+offset)
  }
  return names
}
afterEach(()=>{loadModelArch('/nonexistent/clear-model-memory-cache.gguf');vi.restoreAllMocks();for(const root of roots.splice(0))fs.rmSync(root,{recursive:true,force:true})})
it('reads exact tensor storage spans across shards without reading sparse payloads',()=>{
  const files=fixture();const profile=readQwen4MemoryProfile(files[0],40)
  expect(profile.cpuPinnedMb).toBe(11330)
  expect(profile.gpuMb).toBeGreaterThanOrEqual(19055);expect(profile.gpuMb).toBeLessThan(19057)
  expect(profile.perLayerMb).toBe(464)
  expect(readGGUFHeader(files[1]).tensors[0].bytes).toBe(11000*MiB)
})
it('keeps Qwen4 compute on a 24GB GPU while budgeting the PLE table on the host',()=>{
  const files=fixture()
  const resources={gpus:[{index:0,name:'RTX 3090',vramTotalMb:24576,vramFreeMb:23000}],cpuModel:'test',cpuCores:12,cpuThreads:24,ramTotalMb:64000,ramAvailableMb:54000,cudaAvailable:true,cudaVersion:'12.8',hasAmdGpu:false,totalVramMb:24576,platform:'linux',arch:'x64'}
  const before=computeOptimalArgs(resources,'4-UD-Q3_K_XL',131072)
  loadModelArch(files[0])
  const after=computeOptimalArgs(resources,'4-UD-Q3_K_XL',131072)
  expect(before.nGpuLayers).toBeLessThan(40)
  expect(after.nGpuLayers).toBe(999);expect(after.ctxSize).toBe(131072)
  const small=computeOptimalArgs({...resources,gpus:[{...resources.gpus[0],vramFreeMb:12000}]},'4-UD-Q3_K_XL',131072)
  expect(small.nGpuLayers).toBeGreaterThan(0);expect(small.nGpuLayers).toBeLessThan(40)
})
it('rejects a missing shard instead of underestimating resident host weights',()=>{
  const files=fixture();fs.unlinkSync(files[1]);expect(()=>readQwen4MemoryProfile(files[0],40)).toThrow()
})

it('offers SSD paging separately from resident fit for Qwen4 Q3 on a CUDA laptop',()=>{
  const gpu={index:0,name:'RTX Laptop',vramTotalMb:8192,vramFreeMb:7936}
  const laptop={gpus:[gpu],cpuModel:'test',cpuCores:8,cpuThreads:16,ramTotalMb:16384,ramAvailableMb:12288,cudaAvailable:true,cudaVersion:'12.8',hasAmdGpu:false,totalVramMb:8192,platform:'win32' as const,arch:'x64'}
  const quant='4-UD-Q3_K_XL'
  for (const file of [null,fixture()[0]]) {
    if(file)loadModelArch(file)
    const variants=evaluateVariants(laptop)
    expect(variants.filter(v=>v.diskContext).map(v=>v.quant)).toEqual([quant])
    const q3=variants.find(v=>v.quant===quant)!
    expect(q3).toMatchObject({fits:false,recommended:false,diskContext:131072})
    expect(automaticContext(q3)).toBe(131072)
    expect(()=>computeOptimalArgs(laptop,quant)).toThrow(/Insufficient/)
    expect(computeOptimalArgs(laptop,quant,null,true)).toMatchObject({ctxSize:131072,diskBacked:true})
    expect(computeOptimalArgs(laptop,quant,24576,true).ctxSize).toBe(24576)
    for (const [vramFreeMb,ramAvailableMb,expected] of [[7168,12288,32768],[7935,12288,32768],[7168,13312,131072]]) {
      const limited = {...laptop,ramAvailableMb,gpus:[{...gpu,vramFreeMb}]}
      const selected = evaluateVariants(limited).find(v=>v.quant===quant)!
      expect(selected.fits).toBe(false)
      expect(automaticContext(selected)).toBe(expected)
      expect(computeOptimalArgs(limited,quant,null,true)).toMatchObject({ctxSize:expected,diskBacked:true})
      expect(computeOptimalArgs(limited,quant,24576,true).ctxSize).toBe(24576)
    }
    expect(computeOptimalArgs({...laptop,ramAvailableMb:11000},quant,null,true).ctxSize).toBe(32768)
    for(const change of [{cudaAvailable:false},{ramAvailableMb:8000},{gpus:[{...gpu,sharedMemory:true}]},{gpus:[gpu,gpu]}]){
      expect(computeOptimalArgs({...laptop,...change},quant,null,true).diskBacked).toBeFalsy()
    }
  }
})
