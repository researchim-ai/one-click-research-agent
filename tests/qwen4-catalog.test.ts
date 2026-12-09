import { it, expect } from 'vitest'
import { MODEL_FAMILIES, MODEL_VARIANTS, FAMILY_QWEN4_35B, getArch } from '../electron/resources'
import { resolveModelFiles } from '../electron/model-files'

const name=(part:number)=>`UD-Q3_K_XL/Qwen4-35B-A3B-UD-Q3_K_XL-${String(part).padStart(5,'0')}-of-00002.gguf`
it('exposes exactly the two supported families with complete Qwen4 weight sizes',()=>{
  expect(MODEL_FAMILIES.map(f=>f.id).sort()).toEqual(['qwen3.8-27b','qwen4-35b-a3b'])
  expect(MODEL_VARIANTS.some(v=>v.quant.startsWith('36-')||v.family==='qwen3.5-35b')).toBe(false)
  expect(MODEL_VARIANTS.some(v=>v.quant.startsWith('9B-')||v.family==='qwen3.5-9b')).toBe(false)
  const q=MODEL_VARIANTS.find(v=>v.quant==='4-UD-Q3_K_XL')!
  expect(q.repoId).toBe('unsloth/Qwen4-35B-A3B-GGUF')
  expect(q.sizeMb).toBe(Math.ceil((19360743520+11520258240)/1048576))
  for(const f of MODEL_FAMILIES) expect(MODEL_VARIANTS.find(v=>v.quant===f.defaultQuant)?.family).toBe(f.id)
})
it('uses Qwen4 architecture metadata without treating its native context as a hardware guarantee',()=>{
  const arch=getArch(FAMILY_QWEN4_35B)
  expect(arch.architecture).toBe('qwen4exp');expect(arch.blockCount).toBe(40)
  expect(arch.kvLayers).toBe(10);expect(arch.contextLength).toBe(1048576)
  expect(arch.indexerKvBytesPerLayerQ8).toBe(272)
  expect((arch.kvBytesPerLayerQ8+arch.indexerKvBytesPerLayerQ8)*arch.kvLayers*131072/1048576).toBe(1700)
})
it('requires all numbered shards and returns the first as the server entrypoint',()=>{
  const files=[{rfilename:name(2)},{rfilename:name(1)}]
  expect(resolveModelFiles(files,'4-UD-Q3_K_XL','qwen4-35b-a3b').map(f=>f.rfilename)).toEqual([name(1),name(2)])
  expect(resolveModelFiles(files.slice(0,1),'4-UD-Q3_K_XL','qwen4-35b-a3b')).toEqual([])
})
it('does not cross-match old families, another quant, MTP or unsafe paths',()=>{
  const files=[{rfilename:name(1)},{rfilename:name(2)},
    {rfilename:'Qwen3.6-35B-A3B-UD-Q3_K_XL.gguf'},
    {rfilename:'Qwen4-35B-A3B-UD-Q3_K_XL-extra.gguf'},
    {rfilename:'MTP/Qwen4-35B-A3B-UD-Q3_K_XL.gguf'},
    {rfilename:'../Qwen4-35B-A3B-UD-Q3_K_XL.gguf'}]
  expect(resolveModelFiles(files,'4-UD-Q3_K_XL','qwen4-35b-a3b').map(f=>f.rfilename)).toEqual([name(1),name(2)])
  expect(resolveModelFiles([{rfilename:'Qwen3.5-35B-A3B-UD-Q3_K_XL.gguf'}],'4-UD-Q3_K_XL','qwen4-35b-a3b')).toEqual([])
})
