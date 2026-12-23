import { it,expect,vi,afterEach } from 'vitest'
import fs from 'node:fs'
import path from 'node:path'
import os from 'node:os'
import { createHash } from 'node:crypto'
import { spawn } from 'node:child_process'
import JSZip from 'jszip'
import { uvTarget,privatePythonEnv,verifiedDownload,withRuntimeLock,runRuntimeProgram,extractWindowsUv,setRuntimeDownloadFetch } from '../electron/managed-python'
import { NativeSearchService,nativeSearchPaths,nativeSearchInstallPath } from '../electron/native-search'
import { shouldEnableWebSearchTool,loadWebSearchConfig } from '../electron/searxng'
import { load,withRunConfig } from '../electron/config'
import { portableValkeySource,NATIVE_SEARCH_COMPAT_VERSION,frozenSearxngVersion } from '../electron/native-search-compat'
// Exercise all retries without sleeping for the production backoff.
vi.mock('node:timers/promises',async importOriginal=>({
 ...await importOriginal<typeof import('node:timers/promises')>(),
 setTimeout:async()=>undefined,
}))
const directory=()=>fs.mkdtempSync(path.join(os.tmpdir(),'native-search-test-'))
const env=()=>({...privatePythonEnv(os.tmpdir()),...(process.versions.electron?{ELECTRON_RUN_AS_NODE:'1'}:{})})
it('keeps Windows wheel DLLs below MAX_PATH for deep Unicode project roots without sharing environments',()=>{
 const root='D:\\a\\one-click-research-agent\\one-click-research-agent\\.research\\native-search-electron-ci\\Поиск с пробелами',home='C:\\Users\\runneradmin'
 const install=nativeSearchInstallPath(root,'win32',home)
 expect(install.startsWith(home+'\\.oca\\s\\')).toBe(true)
 const wheelDll='\\env\\Lib\\site-packages\\curl_cffi.libs\\libcurl-impersonate-ae864b926b0a86bfa3b18a664407a1ab.dll'
 expect((install+wheelDll).length).toBeLessThan(240)
 expect((path.win32.join(root,'search','native',path.win32.basename(install))+wheelDll).length).toBeGreaterThan(240)
 expect((nativeSearchInstallPath(root+'\\Ещё одна вложенная папка','win32',home)+wheelDll).length).toBeLessThan(240)
 expect(nativeSearchInstallPath(root.toUpperCase(),'win32',home)).toBe(install)
 expect(nativeSearchInstallPath(root+'-other','win32',home)).not.toBe(install)
 expect(nativeSearchInstallPath('C:\\oca','win32',home)).toContain('C:\\oca\\search\\native\\')
 expect(nativeSearchInstallPath('/deep/project','linux',home)).toContain('/deep/project/search/native/')
 expect(nativeSearchInstallPath('/deep/project','darwin',home)).toContain('/deep/project/search/native/')
})
it('freezes pinned archive provenance without invoking a system Git installation',()=>{
 const commit='8db8dcca1d56edcc537a5094384b6d32fa264ae4',source=frozenSearxngVersion(commit)
 expect(source).toContain('VERSION_TAG = "0+oca.8db8dcca1d56"')
 expect(source).toContain(`GIT_BRANCH = "${commit}"`)
 expect(source).not.toContain('subprocess')
 expect(()=>frozenSearxngVersion('invalid')).toThrow('Invalid')
})
afterEach(()=>{setRuntimeDownloadFetch();vi.unstubAllGlobals();vi.unstubAllEnvs();vi.restoreAllMocks()})
it('guards the pinned POSIX-only Valkey diagnostics and invalidates older installed environments',()=>{
 const source=`import os
import pwd
def initialize():
    try:
        connect()
    except ValkeyError:
        _pw = pwd.getpwuid(os.getuid())
        logger.exception("[%s (%s)] can't connect valkey DB ...", _pw.pw_name, _pw.pw_uid)
    return False
`
 const patched=portableValkeySource(source)
 expect(patched).toContain('except ImportError:\n    pwd = None')
 expect(patched).toContain("if pwd is not None and hasattr(os, 'getuid'):")
 expect(patched).toContain("os.environ.get('USERNAME')")
 expect(patched).toContain('return False')
 expect(portableValkeySource(patched)).toBe(patched)
 expect(()=>portableValkeySource('unexpected upstream implementation')).toThrow('does not match')
 expect(nativeSearchPaths('/private/runtime').install).toContain(NATIVE_SEARCH_COMPAT_VERSION)
})
it('extracts only uv.exe from a verified Windows ZIP without PowerShell and fails explicitly for an invalid archive',async()=>{
 const root=directory(),archive=path.join(root,'uv.zip'),destination=path.join(root,'uv.exe')
 const bytes=Buffer.from('MZ_WINDOWS_EXECUTABLE_FIXTURE'),zip=new JSZip()
 zip.file('uv.exe',bytes);zip.file('uvx.exe','NOT_NEEDED');zip.file('nested/ignored.txt','NOT_NEEDED')
 try{
  fs.writeFileSync(archive,await zip.generateAsync({type:'nodebuffer'}))
  await extractWindowsUv(archive,destination)
  expect(fs.readFileSync(destination)).toEqual(bytes)
  expect(fs.readdirSync(root).sort()).toEqual(['uv.exe','uv.zip'])
  await expect(extractWindowsUv(archive,destination)).rejects.toThrow('EEXIST')
  fs.unlinkSync(destination)
  for(const invalid of [new JSZip().file('nested/uv.exe',bytes),new JSZip().file('uv.exe','NOT_AN_EXECUTABLE')]){
   fs.writeFileSync(archive,await invalid.generateAsync({type:'nodebuffer'}))
   await expect(extractWindowsUv(archive,destination)).rejects.toThrow(/missing|Invalid/)
   expect(fs.existsSync(destination)).toBe(false)
  }
 }finally{fs.rmSync(root,{recursive:true,force:true})}
})
it('selects pinned uv builds for the supported OS/architecture pairs without requiring Docker or system Python',()=>{
 for(const platform of ['linux','darwin','win32']as const)for(const arch of ['x64','arm64'])expect(uvTarget(platform,arch)).toMatch(/x86_64|aarch64/)
 expect(()=>uvTarget('linux','ia32')).toThrow('unavailable')
 expect(shouldEnableWebSearchTool({webSearchProvider:'native-searxng',searxngBaseUrl:null})).toBe(true)
})
it('isolates runtime caches and removes project/system Python configuration without changing process environment',()=>{
 vi.stubEnv('PYTHONPATH','UNTRUSTED_PROJECT');vi.stubEnv('VIRTUAL_ENV','USER_ENV');vi.stubEnv('UV_INDEX_URL','https://untrusted.invalid');vi.stubEnv('PIP_INDEX_URL','https://untrusted.invalid')
 const value=privatePythonEnv('/private/runtime')
 expect(value.PYTHONPATH).toBeUndefined();expect(value.VIRTUAL_ENV).toBeUndefined();expect(value.UV_INDEX_URL).toBeUndefined();expect(value.PIP_INDEX_URL).toBeUndefined()
 expect(value.UV_PYTHON_INSTALL_DIR).toBe(path.join('/private/runtime','python'));expect(value.PYTHONNOUSERSITE).toBe('1');expect(value.PATH).toBe(process.env.PATH);expect(process.env.PYTHONPATH).toBe('UNTRUSTED_PROJECT')
})
it('verifies download hashes, reuses the cached archive without fetching and removes failed partial files',async()=>{
 const root=directory(),file=path.join(root,'archive'),body=Buffer.from('OFFICIAL_ARCHIVE'),sha=createHash('sha256').update(body).digest('hex')
 const fetcher=vi.fn(async()=>new Response(body));vi.stubGlobal('fetch',fetcher)
 try{
  await verifiedDownload('https://example.invalid/archive',file,sha);expect(fs.readFileSync(file)).toEqual(body)
  await verifiedDownload('https://example.invalid/archive',file,sha);expect(fetcher).toHaveBeenCalledTimes(1)
  fs.writeFileSync(file,'CORRUPTED');await verifiedDownload('https://example.invalid/archive',file,sha);expect(fetcher).toHaveBeenCalledTimes(2)
  await expect(verifiedDownload('https://example.invalid/archive',path.join(root,'wrong'),'0'.repeat(64))).rejects.toThrow('SHA256 mismatch')
  expect(fs.readdirSync(root)).toEqual(['archive'])
 }finally{fs.rmSync(root,{recursive:true,force:true})}
})
it('uses the injected desktop transport and retains URL, network causes and failed stream cleanup',async()=>{
 const root=directory(),file=path.join(root,'archive'),body=Buffer.from('DESKTOP_DOWNLOAD'),sha=createHash('sha256').update(body).digest('hex')
 const nodeFetch=vi.fn(()=>{throw new Error('Node transport must not run')});vi.stubGlobal('fetch',nodeFetch)
 const desktopFetch=vi.fn(async()=>new Response(body));setRuntimeDownloadFetch(desktopFetch)
 try{
  await verifiedDownload('https://example.invalid/desktop',file,sha)
  expect(fs.readFileSync(file)).toEqual(body);expect(desktopFetch).toHaveBeenCalledTimes(1);expect(nodeFetch).not.toHaveBeenCalled()
  fs.unlinkSync(file)
  setRuntimeDownloadFetch(async()=>{throw new TypeError('fetch failed',{cause:Object.assign(new Error('DNS unavailable'),{code:'ENOTFOUND'})})})
  await expect(verifiedDownload('https://example.invalid/runtime',file,sha)).rejects.toThrow(/example.invalid\/runtime.*ENOTFOUND.*DNS unavailable/)
  expect(fs.readdirSync(root)).toEqual([])
  setRuntimeDownloadFetch(async()=>new Response(new ReadableStream({start(controller){controller.enqueue(body);controller.error(new Error('STREAM_RESET'))}})))
  await expect(verifiedDownload('https://example.invalid/runtime',file,sha)).rejects.toThrow('STREAM_RESET')
  expect(fs.readdirSync(root)).toEqual([])
  expect(privatePythonEnv(root).UV_SYSTEM_CERTS).toBe('true')
 }finally{fs.rmSync(root,{recursive:true,force:true})}
})
it('preserves the failing preparation phase and diagnostics path instead of a bare fetch failure',async()=>{
 const root=directory(),service=new NativeSearchService(root,async(_root,_signal,progress)=>{
  progress?.('installing-python');throw new Error('Download https://example.invalid/uv.zip: ENOTFOUND')
 })
 try{
  await expect(service.ensure()).rejects.toThrow(/\[installing-python\].*ENOTFOUND.*Diagnostics:/)
  const receipt=JSON.parse(fs.readFileSync(nativeSearchPaths(root).receipt,'utf8'))
  expect(receipt.phase).toBe('error');expect(receipt.error).toContain('[installing-python]');expect(receipt.error).toContain(nativeSearchPaths(root).receipt)
 }finally{await service.stop();fs.rmSync(root,{recursive:true,force:true})}
})
it('serializes installers, cancels waiters without stealing a live lock and recovers only an exited owner',async()=>{
 const root=directory();let release!:()=>void
 try{
  const first=withRuntimeLock(root,undefined,()=>new Promise<void>(r=>{release=r}));const controller=new AbortController()
  const waiting=withRuntimeLock(root,controller.signal,async()=>{throw new Error('Should never run')});controller.abort();await expect(waiting).rejects.toThrow('canceled');expect(fs.existsSync(path.join(root,'.install.lock'))).toBe(true)
  release();await first;expect(fs.existsSync(path.join(root,'.install.lock'))).toBe(false)
  fs.writeFileSync(path.join(root,'.install.lock'),JSON.stringify({pid:9876543,token:'exited'}))
  const kill=vi.spyOn(process,'kill').mockImplementation((pid,signal)=>{expect(pid).toBe(9876543);expect(signal).toBe(0);throw Object.assign(new Error('gone'),{code:'ESRCH'})})
  expect(await withRuntimeLock(root,undefined,async()=>42)).toBe(42);kill.mockRestore();expect(fs.existsSync(path.join(root,'.install.lock'))).toBe(false)
 }finally{fs.rmSync(root,{recursive:true,force:true})}
})
it('runs executable arguments literally, preserves diagnostics and cancels owned installer processes',async()=>{
 const root=directory(),controller=new AbortController()
 try{
  expect(await runRuntimeProgram(process.execPath,['-e','process.stdout.write(process.argv[1])','literal $() & ; % !'],{cwd:root,env:env()})).toBe('literal $() & ; % !')
  await expect(runRuntimeProgram(process.execPath,['-e','console.error("INSTALL_DIAGNOSTIC");process.exit(7)'],{cwd:root,env:env()})).rejects.toThrow('INSTALL_DIAGNOSTIC')
  const ready=path.join(root,'ready'),late=path.join(root,'late'),program=`const fs=require('node:fs');fs.writeFileSync(${JSON.stringify(ready)},'ready');setTimeout(()=>fs.writeFileSync(${JSON.stringify(late)},'BAD'),900);setInterval(()=>{},1000)`
  const pending=runRuntimeProgram(process.execPath,['-e',program],{cwd:root,env:env(),signal:controller.signal,timeoutMs:5000})
  const end=Date.now()+3000;while(!fs.existsSync(ready)){if(Date.now()>end)throw new Error('Fixture not ready');await new Promise(r=>setTimeout(r,10))}
  controller.abort();await expect(pending).rejects.toThrow('canceled');await new Promise(r=>setTimeout(r,1000));expect(fs.existsSync(late)).toBe(false)
 }finally{controller.abort();fs.rmSync(root,{recursive:true,force:true})}
},12000)
it('reports progress observer failures instead of crashing or leaving a process behind',async()=>{
 const root=directory()
 try{await expect(runRuntimeProgram(process.execPath,['-e','console.error("READY");setInterval(()=>{},1000)'],{cwd:root,env:env(),timeoutMs:3000,progress:()=>{throw new Error('Progress sink failed')}})).rejects.toThrow('Progress sink failed')}
 finally{fs.rmSync(root,{recursive:true,force:true})}
},5000)
it('serves only its owned identity, coalesces concurrent starts and closes the actual server port',async()=>{
 const root=directory(),phases:string[]=[];let launches=0
 const script=path.join(root,'fixture.cjs')
 fs.writeFileSync(script,"let broken=false;require('node:http').createServer((req,res)=>{if(req.url==='/break'){broken=true;res.end('broken');return}res.setHeader('content-type','application/json');res.end(JSON.stringify({service:'oca-searxng',instance:broken?'WRONG_INSTANCE':process.env.OCA_SEARCH_INSTANCE,json_api:true}))}).listen(Number(process.argv[2]),'127.0.0.1')")
 const service=new NativeSearchService(root,async(_root,_signal,progress)=>{
  progress?.('installing-python');const paths=nativeSearchPaths(root);fs.mkdirSync(path.dirname(paths.python),{recursive:true});fs.writeFileSync(paths.python,'FIXTURE_ONLY');fs.writeFileSync(paths.marker,JSON.stringify({revision:service.snapshot().revision}));return process.execPath
 },((_exe,args,options)=>{launches++;return spawn(process.execPath,[script,args![2]],{...options,env:{...options!.env,...(process.versions.electron?{ELECTRON_RUN_AS_NODE:'1'}:{})}})})as typeof spawn)
 try{
  const [a,b]=await Promise.all([service.ensure(phase=>phases.push(phase)),service.ensure()]);expect(a).toBe(b);expect(launches).toBe(1);expect(phases).toContain('ready');expect(await service.probe()).toBe(true)
  await fetch(a+'/break');expect(await service.probe()).toBe(false)
  await service.stop();await expect(fetch(a)).rejects.toThrow();expect(service.snapshot().phase).toBe('stopped')
 }finally{await service.stop();fs.rmSync(root,{recursive:true,force:true})}
},20000)
it('cancels a startup even when stop arrives before asynchronous preparation starts',async()=>{
 const root=directory();let launches=0
 const service=new NativeSearchService(root,async(_root,signal)=>{if(signal.aborted)throw new Error('canceled');return new Promise((_resolve,reject)=>signal.addEventListener('abort',()=>reject(new Error('canceled')),{once:true}))},(()=>{launches++;throw new Error('Must not launch')})as any)
 try{const pending=service.ensure();const rejected=expect(pending).rejects.toThrow('canceled');await service.stop();await rejected;expect(launches).toBe(0);expect(service.active).toBe(false);expect(service.snapshot().phase).toBe('not-installed')}
 finally{await service.stop();fs.rmSync(root,{recursive:true,force:true})}
})
it('uses the run snapshot for web search rather than another project\'s saved settings',()=>{
 const conf={...load(),webSearchProvider:'native-searxng' as const,searxngBaseUrl:null}
 withRunConfig(conf,()=>expect(loadWebSearchConfig().webSearchProvider).toBe('native-searxng'))
})

it('allows a transfer longer than three minutes while data continues to arrive',async()=>{
 const root=directory(),file=path.join(root,'slow'),bytes=Buffer.from('abc')
 vi.useFakeTimers({toFake:['setTimeout','clearTimeout']})
 try{
  setRuntimeDownloadFetch(async(_url,{signal})=>({
   ok:true,status:200,body:{async *[Symbol.asyncIterator](){
    for(const byte of bytes){
     vi.advanceTimersByTime(110000)
     expect(signal!.aborted).toBe(false)
     yield Buffer.from([byte])
    }
   }}
  } as unknown as Response))
  await verifiedDownload('https://example.invalid/slow',file,createHash('sha256').update(bytes).digest('hex'))
  expect(fs.readFileSync(file)).toEqual(bytes)
  expect(vi.getTimerCount()).toBe(0)
 }finally{vi.useRealTimers();setRuntimeDownloadFetch();fs.rmSync(root,{recursive:true,force:true})}
})

it('recovers after an idle timeout with a Range request and verifies the entire archive',async()=>{
 const root=directory(),file=path.join(root,'stalled')
 let calls=0
 vi.useFakeTimers({toFake:['setTimeout','clearTimeout']})
 try{
  setRuntimeDownloadFetch(async(_url,{signal,headers})=>{
   if(++calls===1)return {
    ok:true,status:200,body:{async *[Symbol.asyncIterator](){
     yield Buffer.from('abc')
     vi.advanceTimersByTime(181000)
     expect(signal!.aborted).toBe(true)
     signal!.throwIfAborted()
    }}
   } as unknown as Response
   expect(new Headers(headers).get('range')).toBe('bytes=3-')
   return new Response('def',{status:206,headers:{'content-range':'bytes 3-5/6'}})
  })
  await verifiedDownload('https://example.invalid/stalled',file,createHash('sha256').update('abcdef').digest('hex'))
  expect(calls).toBe(2)
  expect(fs.readFileSync(file,'utf8')).toBe('abcdef')
  expect(fs.readdirSync(root)).toEqual(['stalled'])
 }finally{vi.useRealTimers();setRuntimeDownloadFetch();fs.rmSync(root,{recursive:true,force:true})}
})

it('retains a partial archive on cancel, and restarts safely if the mirror ignores Range',async()=>{
 const root=directory(),file=path.join(root,'canceled'),ctrl=new AbortController()
 const sha=createHash('sha256').update('abcdef').digest('hex')
 try{
  setRuntimeDownloadFetch(async()=>({ok:true,status:200,body:{async *[Symbol.asyncIterator](){
   yield Buffer.from('abc')
   ctrl.abort()
  }}} as unknown as Response))
  await expect(verifiedDownload('https://example.invalid/cancel',file,sha,ctrl.signal)).rejects.toThrow('canceled')
  expect(fs.readFileSync(file+'.part','utf8')).toBe('abc')
  setRuntimeDownloadFetch(async(_url,{headers})=>{
   expect(new Headers(headers).get('range')).toBe('bytes=3-')
   return new Response('abcdef')
  })
  await verifiedDownload('https://example.invalid/cancel',file,sha)
  expect(fs.readFileSync(file,'utf8')).toBe('abcdef')
 }finally{setRuntimeDownloadFetch();fs.rmSync(root,{recursive:true,force:true})}
})
