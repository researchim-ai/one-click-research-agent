import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { EventEmitter } from 'node:events'
import { PassThrough } from 'node:stream'

const state = vi.hoisted(() => ({ dir: '', saveVram:false, split:false, ctx: 262144, vram:24000, ram:50000, disk:false, graphs: 'auto', ubatch: null as number | null, children: [] as any[], spawn: vi.fn(), stopMonitor: vi.fn(), readSamples: vi.fn(), monitor: null as any }))
vi.mock('electron', () => ({ BrowserWindow: class {} }))
vi.mock('child_process', () => ({ spawn: (...args: any[]) => state.spawn(...args), execFile: vi.fn(), execSync: vi.fn(), execFileSync: vi.fn() }))
vi.mock('../electron/model-manager', () => ({ dataDir: () => state.dir }))
vi.mock('../electron/config', () => ({ save: (patch:any) => {state.saveVram=patch.qwen4SaveVram}, load: () => ({ gpuMode: state.split?'split':'single', qwen4SaveVram:state.saveVram, gpuIndex: 1, speculativeDecoding: 'off', reasoningEffort: 'default', generationMode: 'instruct', cudaGraphs: state.graphs, inferenceUbatch: state.ubatch }) }))
vi.mock('../electron/resources', () => ({
  MODEL_VARIANTS: [{ quant: '4-UD-Q3_K_XL', family: 'qwen4-35b-a3b' },{quant:'27-UD-IQ2_XXS',family:'qwen3.8-27b'}], pickBinaryVariant: vi.fn(),
  detect: () => ({ gpus: [{ index: 1, name: 'NVIDIA GeForce RTX 3090', vramFreeMb: state.vram, vramTotalMb: 24576 }], ramAvailableMb: state.ram }),
  detectAsync: async () => ({ gpus: [{ index: 1, name: 'NVIDIA GeForce RTX 3090', vramFreeMb: state.vram, vramTotalMb: 24576 }], ramAvailableMb: state.ram }),
  applyGpuPreferences: (r: any) => r,
  computeOptimalArgs: () => ({ diskBacked: state.disk, nGpuLayers: 999, ctxSize: state.ctx, threads: 12, cacheTypeK: 'q8_0', cacheTypeV: 'q8_0', flashAttn: true, tensorSplit: null }),
}))
vi.mock('../electron/gpu-safety', async importOriginal => ({
  ...await importOriginal<typeof import('../electron/gpu-safety')>(),
  watchGpuSafety: (options: any) => { state.monitor = options; return state.stopMonitor },
  readGpuSamples: () => state.readSamples(),
}))

beforeEach(() => {
  vi.resetModules(); vi.useFakeTimers()
  state.dir = fs.mkdtempSync(path.join(os.tmpdir(), 'server-safety-'))
  const bin = path.join(state.dir, 'llama-bin'); fs.mkdirSync(bin)
  fs.writeFileSync(path.join(bin, process.platform === 'win32' ? 'llama-server.exe' : 'llama-server'), '')
  fs.writeFileSync(path.join(bin, '.variant'), 'ubuntu-vulkan-x64')
  state.saveVram=false; state.split=false; state.ctx = 131072; state.vram=24000; state.ram=50000; state.disk=false; state.graphs = 'auto'; state.ubatch = null; state.children = []; state.stopMonitor.mockClear()
  state.readSamples.mockReset().mockResolvedValue([{ index: 1, uuid: 'GPU-test', freeMiB: 24000, temperature: 43 }])
  state.spawn.mockReset().mockImplementation(() => {
    const child: any = new EventEmitter()
    child.stdout = new PassThrough(); child.stderr = new PassThrough()
    child.exitCode = null; child.signalCode = null; child.kill = vi.fn(() => true)
    child.finish = (code: number | null, signal: string | null) => {
      child.exitCode = code; child.signalCode = signal
      child.emit('exit', code, signal); child.emit('close', code, signal)
    }
    state.children.push(child); return child
  })
})
afterEach(() => { vi.useRealTimers(); fs.rmSync(state.dir, { recursive: true, force: true }) })

it('rechecks a reserve stop through ordinary user Start while automatic starts remain blocked', async () => {
  const server = await import('../electron/server-manager')
  server.start('model.gguf')
  state.monitor.onFault('memory_pressure', 'GPU 1: free VRAM 84 MiB < 256 MiB')
  state.children[0].finish(null, 'SIGTERM')
  expect(() => server.start('model.gguf')).toThrow('[GPU_MEMORY_PRESSURE_BLOCKED]')
  state.readSamples.mockRejectedValueOnce(new Error('driver unavailable'))
  await expect(server.startFromUser('model.gguf')).rejects.toThrow('[GPU_MEMORY_RECOVERY_NOT_READY]')
  state.readSamples.mockResolvedValueOnce([{ index: 1, uuid: 'GPU-test', freeMiB: 84, temperature: 43 }])
  await server.startFromUser('model.gguf')
  expect(state.spawn).toHaveBeenCalledTimes(2)
  expect(state.monitor.stopOnMemoryPressure).toBe(false)
  expect(state.monitor.stopOnTelemetryError).toBe(false)
  expect(JSON.parse(fs.readFileSync(path.join(state.dir, 'failed-launches.json'), 'utf8'))).toEqual({})
})

it('requires a manually updated Qwen4-capable backend and keeps n-gram weights on CPU without mlock',async()=>{
  const server=await import('../electron/server-manager')
  const cp=await import('child_process');vi.mocked(cp.execFileSync).mockReturnValue('--override-tensor')
  const tag=path.join(state.dir,'llama-bin','.release-tag')
  fs.writeFileSync(tag,'b10061')
  expect(()=>server.start('model.gguf',undefined,undefined,'4-UD-Q3_K_XL')).toThrow('Обновите движок кнопкой')
  fs.writeFileSync(tag,'b12900')
  expect(()=>server.start('model.gguf',undefined,undefined,'4-UD-Q3_K_XL')).toThrow('tokenizer qwen4')
  expect(state.spawn).not.toHaveBeenCalled()
  fs.writeFileSync(tag,'b12977')
  server.start('model.gguf',undefined,undefined,'4-UD-Q3_K_XL')
  const args=state.spawn.mock.calls[0][1] as string[]
  expect(args).toContain('per_layer_token_embd=CPU');expect(args).not.toContain('--mlock')
})

it('uses native tensor-aware fitting and lazy PLE reads only when the Qwen4 backend advertises them', async () => {
  const server=await import('../electron/server-manager')
  const cp=await import('child_process')
  vi.mocked(cp.execFileSync).mockReturnValue('--override-tensor --load-mode --lazy-mode --n-gpu-layers --fit-target --fit-ctx')
  fs.writeFileSync(path.join(state.dir,'llama-bin','.release-tag'),'b12977')
  server.start('model.gguf',undefined,undefined,'4-UD-Q3_K_XL')
  const args=state.spawn.mock.calls[0][1] as string[]
  expect(args[args.indexOf('--n-gpu-layers')+1]).toBe('auto')
  expect(args[args.indexOf('--ctx-size')+1]).toBe('131072')
  expect(args[args.indexOf('--fit-target')+1]).toBe('2048')
  expect(args[args.indexOf('--load-mode')+1]).toBe('mmap')
  expect(args[args.indexOf('--lazy-mode')+1]).toBe('on')
  expect(args).not.toContain('--override-tensor')
  expect(args).not.toContain('--tensor-split')
})
it('uses tensor-aware native fitting for 27B and preserves an explicitly requested context',async()=>{
 const server=await import('../electron/server-manager'),cp=await import('child_process')
 vi.mocked(cp.execFileSync).mockReturnValue('--fit --fit-target --fit-ctx --n-gpu-layers')
 state.ctx=24576
 server.start('model.gguf',undefined,undefined,'27-UD-IQ2_XXS',24576)
 const args=state.spawn.mock.calls[0][1] as string[]
 expect(args[args.indexOf('--n-gpu-layers')+1]).toBe('auto')
 expect(args[args.indexOf('--fit-target')+1]).toBe('2048')
 expect(args[args.indexOf('--ctx-size')+1]).toBe('24576')
 expect(args).not.toContain('--lazy-mode')
})

it.each([
  ['vk::Queue::submit: ErrorDeviceLost', 'device_lost'],
  ['vk::Device::allocateMemory: ErrorOutOfDeviceMemory', 'out_of_memory'],
])('stops on %s split across chunks, never restarts, and persists the blocked profile', async (error, kind) => {
  const server = await import('../electron/server-manager')
  server.start('model.gguf')
  const child = state.children[0]
  child.stderr.write(error.slice(0, 15)); child.stderr.write(error.slice(15) + '\n')
  expect(child.kill).toHaveBeenCalledWith('SIGTERM')
  child.finish(null, 'SIGTERM')
  await vi.advanceTimersByTimeAsync(300000)
  expect(state.spawn).toHaveBeenCalledTimes(1)
  const failures = JSON.parse(fs.readFileSync(path.join(state.dir, 'failed-launches.json'), 'utf8'))
  expect(Object.values(failures).map((f: any) => f.kind)).toEqual([kind])
  vi.resetModules()
  const relaunched = await import('../electron/server-manager')
  expect(() => relaunched.start('model.gguf')).toThrow('Автоматический повтор запрещён')
  expect(state.spawn).toHaveBeenCalledTimes(1)
  state.ctx = 65536; relaunched.start('model.gguf')
  expect(state.spawn).toHaveBeenCalledTimes(2)
})

it('records SIGKILL as an unknown process exit instead of claiming device loss', async () => {
  const server = await import('../electron/server-manager')
  server.start('model.gguf'); state.children[0].finish(null, 'SIGKILL')
  await vi.advanceTimersByTimeAsync(300000)
  expect(state.spawn).toHaveBeenCalledTimes(1)
  const failures = JSON.parse(fs.readFileSync(path.join(state.dir, 'failed-launches.json'), 'utf8'))
  expect(Object.values(failures).map((f: any) => f.kind)).toEqual(['process_exit'])
})

it('caps automatic NVIDIA/Vulkan context and refuses an explicitly unsafe launch before spawning', async () => {
  const server = await import('../electron/server-manager')
  state.ctx = 262144
  expect(() => server.start('model.gguf', undefined, undefined, undefined, 262144)).toThrow('ErrorDeviceLost')
  expect(state.spawn).not.toHaveBeenCalled()
  server.start('model.gguf')
  const args = state.spawn.mock.calls[0][1] as string[]
  expect(args[args.indexOf('--ctx-size') + 1]).toBe('131072')
  expect(args[args.indexOf('--ubatch-size') + 1]).toBe('128')
  expect(args[args.indexOf('--parallel') + 1]).toBe('1')
})

it('waits for the owned child to exit and never lets an old kill timer hit its replacement', async () => {
  const server = await import('../electron/server-manager')
  server.start('model.gguf')
  const old = state.children[0], stopping = server.stop()
  expect(() => server.start('model.gguf')).toThrow('Server already running')
  old.finish(null, 'SIGTERM'); await stopping
  server.start('model.gguf')
  const next = state.children[1]
  await vi.advanceTimersByTimeAsync(10000)
  expect(next.kill).not.toHaveBeenCalled()
  expect(server.isRunning()).toBe(true)
  expect(fs.existsSync(path.join(state.dir, 'failed-launches.json'))).toBe(false)
})

it.each([['off', '1'], ['on', undefined], ['auto', undefined]])('applies CUDA graph setting %s to the actual spawned server environment', async (mode, expected) => {
  const server = await import('../electron/server-manager')
  state.graphs = mode!
  server.start('model.gguf')
  expect(state.spawn.mock.calls[0][2].env.GGML_CUDA_DISABLE_GRAPHS).toBe(expected)
})

it('applies the selected physical batch to the actual CUDA launch and rejects invalid settings before spawning', async () => {
  fs.writeFileSync(path.join(state.dir, 'llama-bin', '.variant'), 'ubuntu-cuda-12.8-x64')
  const server = await import('../electron/server-manager')
  state.ubatch = 7
  expect(() => server.start('model.gguf')).toThrow('рабочего буфера')
  expect(state.spawn).not.toHaveBeenCalled()
  state.ubatch = 128
  server.start('model.gguf')
  const args = state.spawn.mock.calls[0][1] as string[]
  expect(args[args.indexOf('--ubatch-size') + 1]).toBe('128')
  expect(args[args.indexOf('--cache-type-k') + 1]).toBe('q8_0')
})
it.each([8192,12288])('uses small prefill microbatches on a CUDA memory budget of %i MiB',async vram=>{
 state.vram=vram;state.ctx=24576
 fs.writeFileSync(path.join(state.dir,'llama-bin','.variant'),'ubuntu-cuda-12.8-x64')
 const server=await import('../electron/server-manager');server.start('model.gguf')
 const args=state.spawn.mock.calls[0][1] as string[]
 expect(args[args.indexOf('--ubatch-size')+1]).toBe('128')
 expect(args[args.indexOf('--ctx-size')+1]).toBe('24576')
 expect(args[args.indexOf('--parallel')+1]).toBe('1')
})
it('does not activate a GPU-labelled build that only reports CPU devices',async()=>{
 const server=await import('../electron/server-manager'),cp=await import('child_process')
 vi.mocked(cp.execFileSync).mockReturnValueOnce('version b12977').mockReturnValueOnce('Available devices:\nCPU: host processor\n')
 expect(server.verifyBinary('/staged/llama-server','ubuntu-cuda-12.8-x64')).toBe(false)
 vi.mocked(cp.execFileSync).mockReturnValueOnce('version b12977').mockReturnValueOnce('Available devices:\n  CUDA0: NVIDIA GeForce RTX 3090 (24576 MiB)\n')
 expect(server.verifyBinary('/staged/llama-server','ubuntu-cuda-12.8-x64')).toBe(true)
})

it('keeps GUI health pending until the first generated response passes, then records actual context',async()=>{
 const server=await import('../electron/server-manager');server.start('model.gguf')
 let valid=false
 vi.stubGlobal('fetch',vi.fn(async(url:string)=>url.endsWith('/health')?Response.json({status:'ok'}):Response.json({choices:[{message:{content:valid?'OK':''}}],usage:{completion_tokens:valid?2:0}})))
 try{
  expect(await server.health()).toEqual({status:'checking model'})
  await expect(server.validateLoadedModel()).rejects.toThrow('no generated text')
  expect(await server.health()).toEqual({status:'checking model'})
  valid=true;await server.validateLoadedModel()
  expect(await server.health()).toEqual({status:'ok'})
  expect(JSON.parse(fs.readFileSync(path.join(state.dir,'model-startup-check.json'),'utf8'))).toMatchObject({status:'passed',outputTokens:2,context:state.ctx})
 }finally{vi.unstubAllGlobals()}
})
it('bounds server host prompt snapshots instead of inheriting an unbounded environment cache',async()=>{
 vi.stubEnv('LLAMA_ARG_CACHE_RAM','-1')
 try{
  const server=await import('../electron/server-manager')
  server.start('/model.gguf')
  expect(state.spawn.mock.calls[0][2].env.LLAMA_ARG_CACHE_RAM).toBe('2432')
  state.children[0].finish(0,null)
 }finally{vi.unstubAllEnvs()}
})

it.each([
  {supported:true, ctx:131072, override:null, expected:512},
  {supported:false, ctx:131072, override:null, expected:512},
  {supported:true, ctx:131072, override:null, expected:256, vram:7935},
  {supported:true, ctx:131072, override:null, expected:256, vram:7168},
  {supported:true, ctx:131072, override:null, expected:256, ram:12287},
  {supported:true, ctx:262144, override:null, expected:256},
  {supported:true, ctx:131072, override:128, expected:128},
])('selects SSD microbatch $expected at ctx=$ctx VRAM=$vram RAM=$ram override=$override cache-ram=$supported',async ({supported,ctx,override,expected,vram=7936,ram=12288})=>{
  const server=await import('../electron/server-manager'),cp=await import('child_process')
  state.disk=true; state.vram=vram; state.ram=ram; state.ctx=ctx; state.ubatch=override
  fs.writeFileSync(path.join(state.dir,'llama-bin','.variant'),'win-cuda-12.8-x64')
  fs.writeFileSync(path.join(state.dir,'llama-bin','.release-tag'),'b13171')
  vi.mocked(cp.execFileSync).mockReturnValue('--override-tensor --load-mode --lazy-mode --n-gpu-layers --fit-target --fit-ctx'+(supported?' --cache-ram --checkpoint-min-step --ctx-checkpoints':' --ctx-checkpoints'))
  server.start('model.gguf',undefined,undefined,'4-UD-Q3_K_XL')
  const args=state.spawn.mock.calls[0][1] as string[]
  expect(server.isDiskBacked()).toBe(true)
  expect(state.spawn.mock.calls[0][2].env.LLAMA_ARG_CACHE_RAM).toBe('0')
  expect(args[args.indexOf('--fit-target')+1]).toBe('1536')
  expect(args[args.indexOf('--ubatch-size')+1]).toBe(String(expected))
  expect(args.includes('--cache-ram')).toBe(supported)
  expect(args.includes('--checkpoint-min-step')).toBe(supported)
  expect(args.includes('--ctx-checkpoints')).toBe(supported)
  if (supported) {
    expect(args[args.indexOf('--checkpoint-min-step')+1]).toBe('1024')
    expect(args[args.indexOf('--ctx-checkpoints')+1]).toBe('8')
  }
  if(supported)expect(args[args.indexOf('--cache-ram')+1]).toBe('0')
  expect(args).not.toContain('--mlock')
})

it('uses only regular launches to tune the automatic SSD batch, preserving overrides and context',async()=>{
 const server=await import('../electron/server-manager'),cp=await import('child_process')
 state.disk=true;state.vram=8000;state.ram=13000
 fs.writeFileSync(path.join(state.dir,'llama-bin','.variant'),'win-cuda-12.8-x64')
 fs.writeFileSync(path.join(state.dir,'llama-bin','.release-tag'),'b13171')
 vi.mocked(cp.execFileSync).mockReturnValue('--override-tensor --load-mode --lazy-mode --n-gpu-layers --fit-target --fit-ctx --cache-ram')
 function launch(batch:number,promptMs:number){
   server.start('model.gguf',undefined,undefined,'4-UD-Q3_K_XL')
   const child=state.children.at(-1),args=state.spawn.mock.calls.at(-1)![1]
   expect(args[args.indexOf('--ubatch-size')+1]).toBe(String(batch))
   expect(args[args.indexOf('--ctx-size')+1]).toBe('131072')
   for(let i=0;i<6;i++)child.stderr.write('slot print_timing: prompt eval time = '+promptMs+' ms / 4096 tokens\nslot print_timing: eval time = 5000 ms / 200 tokens\n')
   child.finish(0,null)
 }
 launch(512,50000)
 state.ubatch=128
 launch(128,60000)
 state.ubatch=null
 launch(256,30000)
 launch(256,30000)
 expect(state.spawn).toHaveBeenCalledTimes(4)
})

it.each([
 ['ubuntu-vulkan-x64',8000,'--ubatch-size',128,64],
 ['win-cuda-12.8-x64',24000,'--ubatch-size',512,256],
 ['macos-arm64',16000,'--ubatch-size',512,256],
 ['ubuntu-cpu-x64',0,'--threads',12,9],
] as const)('tunes 27B on %s and isolates contexts',async (variant,vram,flag,initial,trial)=>{
 const server=await import('../electron/server-manager'),cp=await import('child_process')
 fs.writeFileSync(path.join(state.dir,'llama-bin','.variant'),variant)
 vi.mocked(cp.execFileSync).mockReturnValue('')
 state.vram=vram
 if(variant==='macos-arm64')expect(await server.getInstalledInfo()).toMatchObject({backend:'metal',cpuFallbackDespiteGpu:false})
 function launch(expected:number,ms:number){
   server.start('model.gguf',undefined,undefined,'27-UD-IQ2_XXS')
   const child=state.children.at(-1),args=state.spawn.mock.calls.at(-1)![1]
   expect(args[args.indexOf(flag)+1]).toBe(String(expected))
   for(let i=0;i<6;i++)child.stderr.write('slot print_timing: prompt eval time = '+ms+' ms / 4096 tokens\nslot print_timing: eval time = '+ms+' ms / 128 tokens\n')
   child.finish(0,null)
 }
 launch(initial,32000)
 state.ctx=32768
 launch(initial,32000)
 state.ctx=131072
 launch(trial,21000)
 launch(trial,21000)
 expect(state.spawn).toHaveBeenCalledTimes(4)
})

it.each([false,true])('reserves VRAM on otherwise resident A3B with split=%s',async split=>{
 const server=await import('../electron/server-manager'),cp=await import('child_process')
 state.saveVram=true;state.split=split
 fs.writeFileSync(path.join(state.dir,'llama-bin','.variant'),'ubuntu-cuda-12.8-x64')
 vi.mocked(cp.execFileSync).mockReturnValue('--override-tensor --load-mode --lazy-mode --n-gpu-layers --fit-target --fit-ctx --cache-ram')
 const gpus=(split?[24000,16000]:[24000]).map((vramFreeMb,index)=>({index,name:'NVIDIA',vramTotalMb:24576,vramFreeMb}))
 server.start('model.gguf',undefined,undefined,'4-UD-Q3_K_XL',undefined,undefined,{gpus,ramAvailableMb:50000} as any)
 const [,args,opts]=state.spawn.mock.calls[0]
 expect(server.isDiskBacked()).toBe(true)
 expect(args[args.indexOf('--fit-target')+1]).toBe(split?'20800,12800':'17600')
 expect(args[args.indexOf('--load-mode')+1]).toBe('mmap')
 expect(args[args.indexOf('--lazy-mode')+1]).toBe('on')
 expect(opts.env.LLAMA_ARG_CACHE_RAM).toBe('0')
 expect(args[args.indexOf('--ctx-size')+1]).toBe('131072')
})
it.each(['win-cpu-x64','win-vulkan-x64','win-cuda-12.4-x64','ubuntu-vulkan-x64','macos-arm64'])('recovers stale savings on %s and keeps the model across restarts',async variant=>{
 const server=await import('../electron/server-manager'),cp=await import('child_process')
 fs.writeFileSync(path.join(state.dir,'llama-bin','.variant'),variant)
 state.saveVram=true
 vi.mocked(cp.execFileSync).mockReturnValue('--override-tensor')
 const send=vi.fn(),win={isDestroyed:()=>false,webContents:{isDestroyed:()=>false,send}} as any
 await server.startFromUser('model.gguf',win,'4-UD-Q3_K_XL')
 expect(send.mock.calls.some(([,msg])=>msg.includes('без лимита видеопамяти'))).toBe(true)
 expect(state.saveVram).toBe(false)
 expect(server.isDiskBacked()).toBe(false)
 state.children[0].finish(0,null)
 await server.startAsync('model.gguf',win,'4-UD-Q3_K_XL')
 expect(state.spawn).toHaveBeenCalledTimes(2)
 expect(state.spawn.mock.calls[1][1]).toContain('model.gguf')
})

it('preserves the preference for unrelated 27B launches',async()=>{
 const server=await import('../electron/server-manager'),cp=await import('child_process')
 state.saveVram=true
 vi.mocked(cp.execFileSync).mockReturnValue('--override-tensor')
 server.start('model.gguf',undefined,undefined,'27-UD-IQ2_XXS')
 expect(server.isDiskBacked()).toBe(false)
 expect(state.saveVram).toBe(true)
})

it.each(['27-UD-IQ2_XXS','4-UD-Q3_K_XL'])('enables supported checkpoint options without requiring SSD for %s',async quant=>{
  const server=await import('../electron/server-manager'),cp=await import('child_process')
  fs.writeFileSync(path.join(state.dir,'llama-bin','.release-tag'),'b13171')
  vi.mocked(cp.execFileSync).mockReturnValue('--override-tensor --checkpoint-min-step --ctx-checkpoints')
  server.start('model.gguf',undefined,undefined,quant)
  const args=state.spawn.mock.calls[0][1] as string[]
  expect(server.isDiskBacked()).toBe(false)
  expect(args).toContain('--checkpoint-min-step')
  expect(args[args.indexOf('--checkpoint-min-step')+1]).toBe('1024')
  expect(args[args.indexOf('--ctx-checkpoints')+1]).toBe('8')
})

it.each([[11264,9000,512],[8000,9000,256],[11264,7000,1024],[11264,4096,1024],[11264,8192,512],[11264,3072,256],[10240,4096,256]])('fits SSD experts without a 6400 MiB cap at %i GPU and %i RAM free',async (free,ram,batch)=>{
 const server=await import('../electron/server-manager'),cp=await import('child_process')
 state.saveVram=true
 fs.writeFileSync(path.join(state.dir,'llama-bin','.variant'),'win-cuda-12.8-x64')
 vi.mocked(cp.execFileSync).mockReturnValue('--override-tensor --load-mode --lazy-mode --n-gpu-layers --fit-target --fit-ctx --cache-ram')
 const gpus=[{index:1,name:'RTX 5070 Ti Laptop',vramTotalMb:12288,vramFreeMb:free,backend:'cuda'}]
 server.start('model.gguf',undefined,undefined,'4-UD-Q3_K_XL',undefined,undefined,{gpus,ramTotalMb:16100,ramAvailableMb:ram,cudaAvailable:true} as any)
 const [,args,opts]=state.spawn.mock.calls[0]
 expect(server.isDiskBacked()).toBe(true)
 expect(args[args.indexOf('--fit-target')+1]).toBe('1536')
 expect(args[args.indexOf('--ubatch-size')+1]).toBe(String(batch))
 expect(opts.env.LLAMA_ARG_CACHE_RAM).toBe('0')
})

it.each([
  { free: 6144, ram: 5120, ctx: 131072, margin: 768, batch: 512 },
  { free: 7168, ram: 5120, ctx: 131072, margin: 768, batch: 512 },
  { free: 6144, ram: 5120, ctx: 16384, margin: 768, batch: 512 },
  { free: 6143, ram: 5120, ctx: 131072, margin: 1536, batch: 256 },
  { free: 6144, ram: 4095, ctx: 131072, margin: 1536, batch: 256 },
  { free: 6144, ram: 5120, ctx: 262144, margin: 1536, batch: 256 },
  { free: 6144, ram: 5120, ctx: 131072, margin: 1536, batch: 128, override: 128 },
])('fits 8 GiB laptop with $free MiB free, $ram MiB RAM, $ctx context and batch $batch', async row => {
  const server = await import('../electron/server-manager')
  const cp = await import('child_process')
  state.ctx = row.ctx
  state.ubatch = row.override ?? null
  fs.writeFileSync(path.join(state.dir, 'llama-bin', '.variant'), 'win-cuda-12.8-x64')
  vi.mocked(cp.execFileSync).mockReturnValue('--override-tensor --load-mode --lazy-mode --n-gpu-layers --fit-target --fit-ctx --cache-ram')
  const gpus = [{ index: 1, name: 'RTX 4060 Laptop GPU', vramTotalMb: 8192, vramFreeMb: row.free, backend: 'cuda' }]
  server.start('model.gguf', undefined, undefined, '4-UD-Q3_K_XL', row.ctx, undefined,
    { gpus, ramTotalMb: 16100, ramAvailableMb: row.ram, cudaAvailable: true } as any)
  const [, args] = state.spawn.mock.calls[0]
  expect(server.isDiskBacked()).toBe(true)
  for (const [flag, expected] of Object.entries({
    '--fit-target': row.margin, '--ubatch-size': row.batch, '--ctx-size': row.ctx,
    '--cache-type-k': 'q8_0', '--cache-type-v': 'q8_0', '--cache-ram': 0,
  })) {
    expect(args).toContain(flag)
    expect(args[args.indexOf(flag) + 1]).toBe(String(expected))
  }
})

it('reports failed spawn immediately without waiting for an exit event',async()=>{
 const server=await import('../electron/server-manager')
 server.start('model.gguf')
 state.children[0].emit('error',new Error('spawn llama-server.exe ENOENT'))
 await expect(server.waitReady()).rejects.toThrow('ENOENT')
 expect(server.isRunning()).toBe(false)
})

it('keeps the Windows exit status when the server vanishes before the health probe',async()=>{
 const server=await import('../electron/server-manager')
 server.start('model.gguf')
 state.children[0].finish(-1073741515,null)
 await expect(server.waitReady()).rejects.toThrow('0xc0000135')
})

it('checks the actual installed backend, selected GPU and lazy fitting flags before offering SSD',async()=>{
 const server=await import('../electron/server-manager'),cp=await import('child_process')
 const resources={cudaAvailable:true,gpus:[{backend:'cuda'}]} as any
 expect(await server.qwen4PagingStatus(resources)).toBe('vulkan')
 fs.writeFileSync(path.join(state.dir,'llama-bin','.variant'),'win-cuda-13.5-x64')
 expect(await server.qwen4PagingStatus({...resources,gpus:[]})).toBe('no-device')
 const probe=vi.mocked(cp.execFile)
 probe.mockImplementationOnce(((_bin:any,_args:any,_opts:any,done:any)=>done(null,'--override-tensor')) as any)
 expect(await server.qwen4PagingStatus(resources)).toBe('unsupported')
 probe.mockImplementationOnce(((_bin:any,_args:any,_opts:any,done:any)=>done(null,'--load-mode --lazy-mode --n-gpu-layers --fit-target --fit-ctx')) as any)
 expect(await server.qwen4PagingStatus(resources)).toBe('ready')
 expect(await server.qwen4PagingStatus(resources)).toBe('ready')
 expect(probe).toHaveBeenCalledTimes(2)
})

it.each([
  ['allocating 17716.32 MiB on device 0: cudaMalloc failed: out of memory', 'Недостаточно видеопамяти для загрузки модели.'],
  ['VK_ERROR_OUT_OF_DEVICE_MEMORY', 'Недостаточно видеопамяти для загрузки модели.'],
  ['VK_ERROR_OUT_OF_HOST_MEMORY', 'Недостаточно памяти для загрузки модели.'],
])('shows a short message on %s and never restarts the server', async (failure, message) => {
  const server = await import('../electron/server-manager')
  await server.startFromUser('model.gguf')
  const child = state.children[0]
  state.monitor.onSample({ gpus: [{index: 1, uuid: 'GPU-test', freeMiB: 4617}] })
  expect(child.kill).not.toHaveBeenCalled()
  child.stderr.write('model has unused tensor\n' + failure + '\n')
  child.finish(null, 'SIGTERM')
  await expect(server.waitReady()).rejects.toMatchObject({ message })
  expect(fs.readFileSync(path.join(state.dir, 'server-debug.log'), 'utf8')).toContain(failure)
  await vi.advanceTimersByTimeAsync(300000)
  expect(state.spawn).toHaveBeenCalledOnce()
})
