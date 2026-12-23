import {it,expect,afterEach,vi} from 'vitest'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import {evaluateVariants,computeOptimalArgs,memoryBudgets,parseBackendDevices,creditOwnedGpuMemory,applyGpuPreferences,pickBinaryVariant,loadModelArch} from '../electron/resources'
import {desktopCatalog,resolveModelSelection,resolveModelLaunchSelection} from '../model-selection'
import {checkServingResponse} from '../electron/serving-check'
import type {SystemResources} from '../electron/types'
const laptop: SystemResources={gpus:[{index:0,name:'RTX Laptop GPU',vramTotalMb:8192,vramFreeMb:8192}],cpuModel:'fixture',cpuCores:8,cpuThreads:16,ramTotalMb:16384,ramAvailableMb:14336,cudaAvailable:true,cudaVersion:'12.8',hasAmdGpu:false,totalVramMb:8192,platform:'win32',arch:'x64'}
afterEach(()=>{loadModelArch('/nonexistent/clear-model-memory-cache.gguf');vi.unstubAllGlobals();vi.unstubAllEnvs();vi.restoreAllMocks()})
it.each(['27-UD-IQ2_XXS','27-UD-IQ2_S','27-UD-Q2_K_XL'])('offers a bounded %s profile on Windows with 12GB VRAM and 16GB RAM',quant=>{
 const resources={...laptop,gpus:[{...laptop.gpus[0],vramTotalMb:12288,vramFreeMb:11264}],ramAvailableMb:8192}
 const variants=evaluateVariants(resources),variant=variants.find(v=>v.quant===quant)!
 expect(variant.fits).toBe(true)
 const selection=resolveModelSelection(variants,{lastQuant:quant,ctxSize:null,modelSelectionMode:'manual',contextSelectionMode:'auto'})
 expect(selection.canLaunch).toBe(true)
 const args=computeOptimalArgs(resources,quant,selection.context)
 expect(args.ctxSize).toBe(selection.context)
 expect(args.ctxSize).toBeGreaterThanOrEqual(4096)
 expect(args.ctxSize).toBeLessThanOrEqual(131072)
})
it.each(['win32','linux'] as const)('prefers Qwen4 Q3 with a bounded SSD profile on %s',platform=>{
 const resources={...laptop,platform},variants=evaluateVariants(resources)
 const selection=resolveModelSelection(variants,{lastQuant:'27-UD-Q4_K_XL',ctxSize:null,modelSelectionMode:'auto',contextSelectionMode:'auto'})
 expect(selection.quant).toBe('4-UD-Q3_K_XL');expect(variants[0]).toBe(selection.variant)
 expect(selection.context).toBe(selection.variant!.diskContext);expect(selection.context).toBeGreaterThan(32768);expect(selection.canLaunch).toBe(true)
 const args=computeOptimalArgs(resources,selection.quant,null,true)
 expect(args.diskBacked).toBe(true)
 expect(args.ctxSize).toBe(selection.context);expect(args.nGpuLayers).toBeGreaterThan(0);expect(args.nGpuLayers).toBeLessThan(999)
})
it('does not silently replace a manual model or shrink an explicit context after memory changes',()=>{
 const variants=evaluateVariants({...laptop,ramAvailableMb:4096,gpus:[]})
 const result=resolveModelSelection(variants,{lastQuant:'27-UD-Q4_K_XL',ctxSize:262144,modelSelectionMode:'manual',contextSelectionMode:'manual'})
 expect(result.quant).toBe('27-UD-Q4_K_XL');expect(result.context).toBe(262144);expect(result.canLaunch).toBe(false)
 expect(result.canAttemptLaunch).toBe(true)
 expect(resolveModelSelection(variants,{lastQuant:'retired-model',ctxSize:null,modelSelectionMode:'manual'})).toMatchObject({quant:'retired-model',canLaunch:false})
})
it('allows a user launch attempt without an affirmative RAM estimate, preserving the requested context',()=>{
 const resources={...laptop,gpus:[],ramAvailableMb:2048}
 const variants=evaluateVariants(resources)
 const selection=resolveModelSelection(variants,{lastQuant:'27-UD-IQ2_XXS',ctxSize:24576,modelSelectionMode:'manual',contextSelectionMode:'manual'})
 expect(selection.canLaunch).toBe(false);expect(selection.canAttemptLaunch).toBe(true)
 expect(()=>computeOptimalArgs(resources,selection.quant,24576)).toThrow('Insufficient')
 expect(computeOptimalArgs(resources,selection.quant,24576,true)).toMatchObject({ctxSize:24576,nGpuLayers:0})
 expect(()=>computeOptimalArgs(resources,selection.quant,1048576,true)).toThrow('Invalid context')
 const automatic=resolveModelSelection(variants,{lastQuant:'27-UD-Q4_K_XL',ctxSize:null,modelSelectionMode:'auto',contextSelectionMode:'auto'})
 expect(automatic.quant).toBe('4-UD-Q3_K_XL');expect(automatic.context).toBe(16384);expect(automatic.canAttemptLaunch).toBe(true)
})
it('keeps the accepted quant at startup even when auto recommendations change during setup',()=>{
 const variants=evaluateVariants({...laptop,ramTotalMb:65536,ramAvailableMb:50000,gpus:[{...laptop.gpus[0],vramFreeMb:24576,vramTotalMb:24576}]})
 const preferences={lastQuant:'27-UD-IQ2_XXS',ctxSize:24576,modelSelectionMode:'auto' as const,contextSelectionMode:'manual' as const}
 expect(resolveModelSelection(variants,preferences).quant).not.toBe(preferences.lastQuant)
 expect(resolveModelLaunchSelection(variants,preferences)).toMatchObject({quant:preferences.lastQuant,context:24576,canAttemptLaunch:true})
})
it.each(['win32','linux','darwin'] as const)('uses the same 128K-or-smaller default in the selector and server launch on %s',platform=>{
 const shared=platform==='darwin'
 const resources:SystemResources={...laptop,platform,arch:shared?'arm64':'x64',ramTotalMb:65536,ramAvailableMb:48000,cudaAvailable:!shared,
  gpus:[{...laptop.gpus[0],name:shared?'Apple M4':'RTX 3090',backend:shared?'metal':'cuda',sharedMemory:shared,vramTotalMb:shared?65536:24576,vramFreeMb:shared?48000:23552}]}
 const variants=evaluateVariants(resources)
 for(const variant of variants.filter(v=>v.fits)){
  const selection=resolveModelSelection(variants,{lastQuant:variant.quant,ctxSize:32768,modelSelectionMode:'manual',contextSelectionMode:'auto'})
  const args=computeOptimalArgs(resources,variant.quant)
  expect(selection.context,variant.quant).toBe(Math.min(131072,variant.maxCtx))
  expect(args.ctxSize,variant.quant).toBe(selection.context)
  expect(variant.selectableMaxCtx).toBeGreaterThanOrEqual(variant.maxCtx)
  expect(selection.canLaunch).toBe(true)
 }
 const large=variants.find(v=>v.quant==='27-UD-Q4_K_XL')!
 expect(large.maxCtx).toBeGreaterThan(32768)
 const occupied=evaluateVariants({...resources,ramAvailableMb:4096,gpus:[]}).find(v=>v.quant===large.quant)!
 expect(occupied.fits).toBe(false)
})
it('does not offer a fake 4K profile or recommend any model when available memory cannot hold weights and overhead',()=>{
 const resources={...laptop,gpus:[],ramAvailableMb:2048}
 expect(evaluateVariants(resources).some(v=>v.fits||v.recommended)).toBe(false)
 expect(()=>computeOptimalArgs(resources,'27-UD-Q3_K_XL')).toThrow('Insufficient available memory')
})
it('never resurrects retired 9B variants even when host RAM is abundant',()=>{
 const variants=evaluateVariants({...laptop,ramTotalMb:65536,ramAvailableMb:50000})
 expect(variants.some(v=>v.family==='qwen3.5-9b'||v.quant.startsWith('9B-'))).toBe(false)
 expect(variants.find(v=>v.recommended)?.fits).toBe(true)
})
it('budgets Apple Silicon as one pool and enables Metal without pretending CUDA is available',()=>{
 const resources={...laptop,platform:'darwin' as const,arch:'arm64',cudaAvailable:false,gpus:[{index:0,name:'Apple M2',backend:'metal' as const,sharedMemory:true,vramTotalMb:16384,vramFreeMb:14336}]}
 expect(memoryBudgets(resources).capacityMb).toBe(14336)
 expect(applyGpuPreferences(resources).cudaAvailable).toBe(false)
 expect(pickBinaryVariant(resources).primary).toBe('macos-arm64')
 const variants=evaluateVariants(resources),choice=variants.find(v=>v.recommended)!
 expect(choice.family).toBe('qwen3.8-27b');expect(choice.mode).toBe('full_gpu')
 expect(variants.find(v=>v.quant==='27-UD-Q4_K_XL')?.fits).toBe(false)
 expect(computeOptimalArgs(resources,choice.quant).nGpuLayers).toBe(999)
})
it('reads backend-reported device budgets and conservatively treats unknown Vulkan memory as shared',()=>{
 const devices=parseBackendDevices('Available devices:\n Vulkan0: Unknown GPU (8192 MiB, 7168 MiB free)\n Metal0: Apple M2 (16384 MiB, 12000 MiB free)\n invalid: adapter')
 expect(devices).toHaveLength(2);expect(devices[0]).toMatchObject({backend:'vulkan',memoryType:'unknown',sharedMemory:true,vramFreeMb:7168})
 const resources={...laptop,gpus:[devices[0]],cudaAvailable:false,hasAmdGpu:true}
 expect(pickBinaryVariant(resources).primary).toBe('win-vulkan-x64')
 expect(memoryBudgets(resources).capacityMb).toBe(laptop.ramAvailableMb)
})
it('distinguishes known dedicated Vulkan cards from integrated and unknown adapters, with a CPU fallback for a small shared budget',()=>{
 const cards=parseBackendDevices('Vulkan0: AMD Radeon RX 7600 (8192 MiB, 7168 MiB free)\nVulkan1: AMD Radeon 780M Graphics (16384 MiB, 12000 MiB free)\nMetal0: AMD Radeon Pro 5500M (4096 MiB, 3500 MiB free)')
 expect(cards.map(g=>g.memoryType)).toEqual(['dedicated','unified','dedicated'])
 const unknown=parseBackendDevices('Vulkan0: Unknown GPU (1024 MiB, 512 MiB free)')[0]
 const resources={...laptop,gpus:[unknown],cudaAvailable:false}
 const selected=evaluateVariants(resources).find(v=>v.recommended)!
 expect(selected.mode).toBe('cpu');expect(computeOptimalArgs(resources,selected.quant)).toMatchObject({nGpuLayers:0,cacheTypeK:'f16',cacheTypeV:'f16',flashAttn:false})
})
it('credits only this server PID and device, leaving other applications memory unavailable',()=>{
 const resources={...laptop,gpus:[{...laptop.gpus[0],vramFreeMb:1000}]}
 const devices='0, GPU-A\n1, GPU-B',processes='123, GPU-A, 3000\n999, GPU-A, 2500\n123, GPU-B, 5000\n123, GPU-A, 3000'
 expect(creditOwnedGpuMemory(resources,123,devices,processes).gpus[0].vramFreeMb).toBe(4000)
 expect(resources.gpus[0].vramFreeMb).toBe(1000)
 expect(creditOwnedGpuMemory(resources,123,devices,'123, GPU-A, N/A').gpus[0].vramFreeMb).toBe(1000)
})
it('validates a bounded first generated response without calling it a performance benchmark',async()=>{
 const fetcher=vi.fn(async(_url:string,options:any)=>{const body=JSON.parse(options.body);expect(body.max_tokens).toBeLessThanOrEqual(16);expect(body.stream).toBe(false);return Response.json({choices:[{message:{content:'OK'}}],usage:{completion_tokens:2}})})
 vi.stubGlobal('fetch',fetcher)
 expect(await checkServingResponse('http://fixture.invalid/')).toMatchObject({status:'passed',outputTokens:2})
 vi.stubGlobal('fetch',async()=>Response.json({choices:[{message:{content:''}}]}))
 await expect(checkServingResponse('http://fixture.invalid')).rejects.toThrow('no generated text')
 vi.stubGlobal('fetch',async()=>new Response('template failure',{status:400}))
 await expect(checkServingResponse('http://fixture.invalid')).rejects.toThrow('HTTP 400')
})
it('starts fresh configurations in auto mode but preserves legacy manual quantization and context',async()=>{
 const root=fs.mkdtempSync(path.join(os.tmpdir(),'model-choice-migration-'))
 vi.stubEnv('OCA_DATA_DIR',root)
 try{
  vi.resetModules();let config=await import('../electron/config')
  expect(config.load()).toMatchObject({lastQuant:'4-UD-Q3_K_XL',modelSelectionMode:'auto',contextSelectionMode:'auto'})
  fs.writeFileSync(path.join(root,'config.json'),JSON.stringify({lastQuant:'9B-UD-Q4_K_XL',ctxSize:131072}))
  vi.resetModules();config=await import('../electron/config')
  expect(config.load()).toMatchObject({lastQuant:'9B-UD-Q4_K_XL',ctxSize:131072,modelSelectionMode:'manual',contextSelectionMode:'manual'})
  config.save({modelSelectionMode:'auto',contextSelectionMode:'auto'})
  vi.resetModules();config=await import('../electron/config')
  expect(config.load()).toMatchObject({modelSelectionMode:'auto',contextSelectionMode:'auto'})
 }finally{fs.rmSync(root,{recursive:true,force:true})}
})
it('selects architecture-matching ARM64 CPU/Vulkan/CUDA builds and resolves the actual CUDA minor',async()=>{
 const {resolveAsset}=await import('../electron/llama-release')
 expect(pickBinaryVariant({...laptop,platform:'linux',arch:'arm64',gpus:[],cudaAvailable:false} as SystemResources).primary).toBe('ubuntu-arm64')
 expect(pickBinaryVariant({...laptop,platform:'linux',arch:'arm64',gpus:[],cudaAvailable:false,hasVulkanGpu:true}).primary).toBe('ubuntu-vulkan-arm64')
 expect(pickBinaryVariant({...laptop,arch:'arm64',gpus:[],cudaAvailable:false,hasVulkanGpu:true}).primary).toBe('win-vulkan-arm64')
 expect(pickBinaryVariant({...laptop,arch:'arm64',cudaVersion:'13.5'}).primary).toBe('win-cuda-13-arm64')
 const assets=[{name:'llama-b13026-bin-win-cuda-13.5-arm64.zip',size:1,browser_download_url:'https://example.invalid/arm'},{name:'llama-b13026-bin-win-cuda-13.6-x64.zip',size:1,browser_download_url:'https://example.invalid/x64'}]
 expect(resolveAsset(assets,'win-cuda-13-arm64')?.variant).toBe('win-cuda-13.5-arm64')
 expect(resolveAsset(assets,'win-cuda-13-x64')?.variant).toBe('win-cuda-13.6-x64')
})

it('uses the available single GPU with the most free memory unless pinned',()=>{
 const res={...laptop,gpus:[{...laptop.gpus[0],vramFreeMb:512},{...laptop.gpus[0],index:1,vramFreeMb:7900}]}
 expect(applyGpuPreferences(res,'single',null).gpus[0].index).toBe(1)
 expect(applyGpuPreferences(res,'single',0).gpus[0].index).toBe(0)
 expect(applyGpuPreferences(res,'single',99).gpus[0].index).toBe(1)
 expect(applyGpuPreferences(res,'split').gpus).toHaveLength(2)
})

it.each([[8192,7168,12288],[8192,8192,14336],[12288,11264,8192],[12288,11264,12288]])(
 'selects a resident 128K profile when possible with %i MiB GPU, %i free VRAM and %i free RAM',(total,free,ram)=>{
 const res={...laptop,ramAvailableMb:ram,gpus:[{...laptop.gpus[0],vramTotalMb:total,vramFreeMb:free}]}
 const variants=evaluateVariants(res)
 const selected=variants.filter(v=>v.recommended)
 expect(selected).toHaveLength(1)
 expect(selected[0].fits).toBe(true)
 expect(selected[0].diskContext).toBeUndefined()
 expect(selected[0].maxCtx).toBeGreaterThanOrEqual(131072)
 const args=computeOptimalArgs(res,selected[0].quant)
 expect(args.ctxSize).toBe(131072)
 expect(args.nGpuLayers).toBeGreaterThan(0)
 if(variants.some(v=>v.fits && v.bits>=3 && v.maxCtx>=131072))expect(selected[0].bits).toBeGreaterThanOrEqual(3)
})

it.each([8192,12227,12288])('offers only the SSD Q3 profile at 16 GiB RAM and %i MiB CUDA', vramTotalMb=>{
 const res={...laptop,gpus:[{...laptop.gpus[0],vramTotalMb}]}
 const prefs={lastQuant:'27-UD-Q3_K_XL',modelSelectionMode:'manual' as const,ctxSize:null}
 const catalog=desktopCatalog(res,evaluateVariants(res))
 expect(catalog.map(v=>v.quant)).toEqual(['4-UD-Q3_K_XL'])
 expect(resolveModelSelection(catalog,prefs)).toMatchObject({quant:'4-UD-Q3_K_XL',context:131072,canLaunch:true})
 expect(resolveModelLaunchSelection(catalog,prefs).canAttemptLaunch).toBe(false)
 const busy={...res,ramAvailableMb:6000}
 expect(desktopCatalog(busy,evaluateVariants(busy)).map(v=>v.quant)).toEqual(['4-UD-Q3_K_XL'])
})
it('keeps the normal catalog for other backends, shared memory and larger machines',()=>{
 const gpu=laptop.gpus[0]
 for(const change of [{cudaAvailable:false},{ramTotalMb:32768},{gpus:[]},{gpus:[gpu,gpu]},{gpus:[{...gpu,vramTotalMb:24576}]},{gpus:[{...gpu,sharedMemory:true}]}]){
   const res={...laptop,...change}
   const variants=evaluateVariants(res)
   expect(desktopCatalog(res,variants).map(v=>v.quant)).toEqual(variants.map(v=>v.quant))
   expect(desktopCatalog(res,variants).some(v=>v.compactCuda)).toBe(false)
 }
})
it('shifts host pressure onto a 12 GiB laptop card only with enough combined headroom',()=>{
 const res={...laptop,ramAvailableMb:9000,gpus:[{...laptop.gpus[0],vramFreeMb:11264,vramTotalMb:12288}]}
 const quant='4-UD-Q3_K_XL'
 expect(computeOptimalArgs(res,quant,null,true)).toMatchObject({diskBacked:true,ctxSize:131072})
 expect(computeOptimalArgs({...res,ramAvailableMb:8000},quant,null,true).ctxSize).toBeLessThan(131072)
})

it.each(['win32','darwin','linux'] as const)('presents Qwen4 Q3 first without replacing a manual pick on %s',platform=>{
 const res={...laptop,platform,ramTotalMb:65536,ramAvailableMb:54000}
 const variants=desktopCatalog(res,evaluateVariants(res))
 expect(variants[0]).toMatchObject({quant:'4-UD-Q3_K_XL',recommended:true})
 const prefs={lastQuant:'27-UD-Q4_K_XL',ctxSize:null}
 expect(resolveModelSelection(variants,{...prefs,modelSelectionMode:'auto'}).quant).toBe('4-UD-Q3_K_XL')
 expect(resolveModelSelection(variants,{...prefs,modelSelectionMode:'manual'}).quant).toBe(prefs.lastQuant)
})

it('tries CUDA from Windows graphics adapter names even when nvidia-smi is unavailable',()=>{
  const unknown={...laptop,gpus:[],totalVramMb:0,cudaAvailable:false,cudaVersion:null}
  expect(pickBinaryVariant({...unknown,hasNvidiaGpu:true,hasVulkanGpu:true}).primary).toBe('win-cuda-12-x64')
  expect(pickBinaryVariant(unknown).primary).toBe('win-cpu-x64')
  expect(pickBinaryVariant(unknown,true)).toEqual({primary:'win-cuda-12-x64',fallbacks:['win-cuda-13-x64'],needsCudart:true})
  expect(pickBinaryVariant({...unknown,cudaVersion:'13.5'},true).fallbacks).toEqual(['win-cuda-12-x64'])
})
