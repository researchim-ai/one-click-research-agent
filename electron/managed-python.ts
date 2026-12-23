import fs from 'node:fs'
import path from 'node:path'
import { spawn, type ChildProcess } from 'node:child_process'
import { createHash, randomUUID } from 'node:crypto'
import JSZip from 'jszip'
import { UV_VERSION, UV_ASSETS, PYTHON_VERSION } from './runtime-pins'
import { setTimeout as delay } from 'node:timers/promises'
import { replaceFileSync, writeFileAtomic } from './atomic-file'
import { terminateCommandTree } from './command-runner'
export type RuntimeProgress = (phase: string, detail?: string) => void
type DownloadFetch = (url:string, init:RequestInit) => Promise<Response>
let downloadFetch:DownloadFetch|undefined
/** The desktop injects Chromium networking; CLI checks retain Node networking. */
export function setRuntimeDownloadFetch(fetcher?:DownloadFetch):void { downloadFetch=fetcher }
export function runtimeErrorDetail(error:unknown):string {
 const parts:string[]=[],seen=new Set<unknown>()
 const visit=(value:any)=>{
  if(!value||seen.has(value)||seen.size>=8)return
  seen.add(value)
  const text=[value.code,value.message??String(value)].filter(Boolean).join(': ')
  if(text&&!parts.includes(text))parts.push(text)
  visit(value.cause)
  if(Array.isArray(value.errors))value.errors.slice(0,4).forEach(visit)
 }
 visit(error);return parts.join(' → ').slice(0,2000)
}
export function uvTarget(platform:NodeJS.Platform=process.platform,arch:string=process.arch):keyof typeof UV_ASSETS {
 const cpu=arch==='x64'?'x86_64':arch==='arm64'?'aarch64':null
 const suffix=platform==='linux'?'unknown-linux-gnu':platform==='darwin'?'apple-darwin':platform==='win32'?'pc-windows-msvc':null
 const target=`${cpu}-${suffix}`
 if(!cpu||!suffix||!Object.hasOwn(UV_ASSETS,target))throw new Error(`Managed Python is unavailable for ${platform}/${arch}`)
 return target as keyof typeof UV_ASSETS
}
export function privatePythonEnv(root:string,extra:NodeJS.ProcessEnv={}):NodeJS.ProcessEnv{
 const env=Object.fromEntries(Object.entries(process.env).filter(([key])=>!/^(?:PYTHON|PIP_|UV_|SEARXNG_|GRANIAN_|VIRTUAL_ENV$|CONDA_|ELECTRON_RUN_AS_NODE$)/i.test(key)))
 return {...env,UV_CACHE_DIR:path.join(root,'cache'),UV_PYTHON_INSTALL_DIR:path.join(root,'python'),UV_PYTHON_BIN_DIR:path.join(root,'python-bin'),UV_NO_CONFIG:'1',UV_NO_PROGRESS:'1',UV_NO_MODIFY_PATH:'1',UV_SYSTEM_CERTS:'true',UV_HTTP_TIMEOUT:'180',UV_HTTP_CONNECT_TIMEOUT:'45',UV_HTTP_RETRIES:'4',XDG_CACHE_HOME:path.join(root,'cache'),PYTHONNOUSERSITE:'1',PYTHONUTF8:'1',FORCE_COLOR:'0',...extra}
}
export async function stopOwnedChild(child:ChildProcess):Promise<void>{
 if(!child.pid||child.exitCode!==null||child.signalCode!==null)return
 await terminateCommandTree(child.pid,process.platform==='win32')
 if(process.platform!=='win32'){await new Promise(r=>setTimeout(r,200));await terminateCommandTree(child.pid,true)}
}
/** Argument-array execution; no shell, system Python, activation scripts or PATH changes. */
export async function runRuntimeProgram(executable:string,args:string[],options:{cwd:string;env:NodeJS.ProcessEnv;signal?:AbortSignal;timeoutMs?:number;progress?:RuntimeProgress}):Promise<string>{
 if(options.signal?.aborted)throw new Error('Runtime operation canceled')
 const child=spawn(executable,args,{cwd:options.cwd,env:options.env,windowsHide:true,detached:process.platform!=='win32',stdio:['ignore','pipe','pipe']})
 let stdout='',stderr='',stopping:Promise<void>|undefined,canceled=false,timedOut=false,lastProgress=0,observerError:Error|undefined
 let notifyStop!:()=>void
 const stopStarted=new Promise<void>(resolve=>{notifyStop=resolve})
 const stop=()=>{if(!stopping){stopping=stopOwnedChild(child);notifyStop();void stopping.catch(()=>{})}}
 const notify=()=>{try{options.progress?.('working',stderr.slice(-1000))}catch(error:any){observerError=error;stop()}}
 const onAbort=()=>{canceled=true;stop()};options.signal?.addEventListener('abort',onAbort,{once:true})
 const timer=setTimeout(()=>{timedOut=true;stop()},options.timeoutMs??300000)
 const pulse=setInterval(notify,5000)
 child.stdout!.on('data',chunk=>{stdout=(stdout+String(chunk)).slice(-64000)})
 child.stderr!.on('data',chunk=>{stderr=(stderr+String(chunk)).slice(-16000);if(Date.now()-lastProgress>1500){lastProgress=Date.now();notify()}})
 try{
  const closed=new Promise<number|null>((resolve,reject)=>{child.once('error',reject);child.once('close',resolve)})
  const code=await Promise.race([closed,stopStarted.then(async()=>{await stopping;let drain:ReturnType<typeof setTimeout>|undefined;try{return await Promise.race([closed,new Promise<never>((_resolve,reject)=>{drain=setTimeout(()=>reject(new Error('Runtime cleanup could not confirm process exit')),2000)})])}finally{if(drain)clearTimeout(drain)}})])
  if(stopping)await stopping
  if(observerError)throw observerError
  if(canceled)throw new Error('Runtime operation canceled')
  if(timedOut)throw new Error(`Runtime operation timed out after ${(options.timeoutMs??300000)/1000}s (${path.basename(executable)} ${args[0]}). ${stderr.slice(-500)}`)
  if(code!==0)throw new Error(`Runtime command failed (${code}): ${stderr.slice(-5000)||stdout.slice(-1000)}`)
  return stdout
 }finally{clearTimeout(timer);clearInterval(pulse);options.signal?.removeEventListener('abort',onAbort)}
}
const DOWNLOAD_IDLE_MS = 180_000
const MAX_ATTEMPTS = 3

// These archives have pinned hashes. Only a verified file may be installed.
// The caller holds the installer lock while using the private download cache.
export async function verifiedDownload(url:string,file:string,sha256:string,signal?:AbortSignal,progress?:RuntimeProgress,maxBytes=128*1024*1024):Promise<void>{
 const temporary=file+'.part'
 const digest=async(target:string)=>{
  const hash=createHash('sha256')
  for await(const chunk of fs.createReadStream(target,{signal}))hash.update(chunk)
  return hash.digest('hex')
 }
 if(fs.existsSync(file)){
  if(fs.statSync(file).size<=maxBytes && await digest(file)===sha256)return
  fs.unlinkSync(file)
 }
 fs.mkdirSync(path.dirname(file),{recursive:true})
 for(let attempt=1;attempt<=MAX_ATTEMPTS;attempt++){
  signal?.throwIfAborted()
  let offset=0
  if(fs.existsSync(temporary)){
   const stat=fs.lstatSync(temporary)
   if(!stat.isFile()||stat.nlink!==1)throw new Error('Invalid runtime download cache entry')
   if(stat.size>maxBytes)fs.unlinkSync(temporary)
   else offset=stat.size
  }
  if(offset && await digest(temporary)===sha256){replaceFileSync(temporary,file);return}
  const idle=new AbortController()
  const requestSignal=signal?AbortSignal.any([signal,idle.signal]):idle.signal
  const watchdog=setTimeout(()=>idle.abort(),DOWNLOAD_IDLE_MS)
  let handle:fs.promises.FileHandle|undefined
  let retry=false
  try{
   const headers:Record<string,string>={}
   if(offset)headers.Range='bytes='+offset+'-'
   retry=true
   const response=await (downloadFetch??fetch)(url,{signal:requestSignal,headers})
   retry=false
   if(!response.ok||!response.body){
    await response.body?.cancel()
    if(offset && response.status===416)fs.unlinkSync(temporary)
    retry=response.status===408||response.status===429||response.status>=500||(offset>0&&response.status===416)
    throw new Error('HTTP '+response.status)
   }
   if(response.status===206){
    const range=/^bytes (\d+)-(\d+)\/(\d+)$/.exec(response.headers.get('content-range')??'')
    if(!range||Number(range[1])!==offset||Number(range[2])+1!==Number(range[3])||Number(range[3])>maxBytes){
     await response.body.cancel()
     fs.rmSync(temporary,{force:true})
     retry=true
     throw new Error('Invalid download range')
    }
   }else{
    // GitHub or a proxy may ignore Range. Never append a full response.
    if(offset)fs.unlinkSync(temporary)
    offset=0
   }
   handle=await fs.promises.open(temporary,offset?'a':'wx',0o600)
   let bytes=offset,last=0
   watchdog.refresh()
   retry=true
   for await(const chunk of response.body as any){
    requestSignal.throwIfAborted()
    if(!chunk.length)continue
    watchdog.refresh()
    retry=false
    bytes+=chunk.length
    if(bytes>maxBytes){await handle.close();fs.unlinkSync(temporary);throw new Error('Download size limit exceeded')}
    await handle.writeFile(chunk)
    if(Date.now()-last>1000){last=Date.now();progress?.('downloading',String(bytes))}
    retry=true
   }
   clearTimeout(watchdog)
   requestSignal.throwIfAborted()
   retry=false
   await handle.sync();await handle.close()
   if(await digest(temporary)!==sha256){
    fs.unlinkSync(temporary)
    retry=offset>0
    throw new Error('Downloaded archive SHA256 mismatch')
   }
   replaceFileSync(temporary,file)
   return
  }catch(error:any){
   clearTimeout(watchdog)
   await handle?.close().catch(()=>{})
   if(signal?.aborted)throw new Error('Download canceled')
   const detail=idle.signal.aborted?'No download data for 180 seconds':runtimeErrorDetail(error)
   if(fs.existsSync(temporary)&&!fs.statSync(temporary).size)fs.unlinkSync(temporary)
   if(attempt===MAX_ATTEMPTS||!retry)throw new Error(`Download ${new URL(url).origin}${new URL(url).pathname}: ${detail}`,{cause:error})
   progress?.('retry',String(attempt+1))
   await delay(1000*2**(attempt-1),undefined,{signal})
  }finally{clearTimeout(watchdog)}
 }
}
/** Cross-process installer lock. Only stale locks from exited owners are removed;
 * no external process is ever killed to acquire it. */
export async function withRuntimeLock<T>(root:string,signal:AbortSignal|undefined,action:()=>Promise<T>):Promise<T>{
 fs.mkdirSync(root,{recursive:true});const lock=path.join(root,'.install.lock'),token=randomUUID(),deadline=Date.now()+30*60*1000
 for(;;){
  if(signal?.aborted)throw new Error('Installation canceled')
  try{const fd=fs.openSync(lock,'wx',0o600);try{fs.writeFileSync(fd,JSON.stringify({pid:process.pid,token}));fs.fsyncSync(fd)}finally{fs.closeSync(fd)};break}
  catch(error:any){if(error.code!=='EEXIST')throw error
   try{const raw=fs.readFileSync(lock,'utf8'),owner=JSON.parse(raw);if(Number.isSafeInteger(owner.pid)&&owner.pid>1){let alive=true;try{process.kill(owner.pid,0)}catch(e:any){if(e.code==='ESRCH')alive=false}if(!alive&&fs.readFileSync(lock,'utf8')===raw){fs.unlinkSync(lock);continue}}}catch{}
   if(Date.now()>deadline)throw new Error('Another runtime installation is still active; try again later')
   await new Promise(r=>setTimeout(r,250))
  }
 }
 try{return await action()}finally{try{if(JSON.parse(fs.readFileSync(lock,'utf8')).token===token)fs.unlinkSync(lock)}catch{}}
}
export interface ManagedPython { uv:string;python:string;version:string;env:NodeJS.ProcessEnv }
/** Called only after verifiedDownload has checked the pinned archive SHA256.
 * Extract exactly the expected executable, without PowerShell/module discovery,
 * environment-variable handoff or arbitrary archive paths. */
export async function extractWindowsUv(archive:string,destination:string):Promise<void>{
 const zip=await JSZip.loadAsync(fs.readFileSync(archive)),entry=zip.file('uv.exe')
 if(!entry)throw new Error('uv.exe missing from verified Windows archive')
 const bytes=await entry.async('nodebuffer')
 if(bytes.length<2||bytes.length>128*1024*1024||bytes[0]!==0x4d||bytes[1]!==0x5a)throw new Error('Invalid uv.exe in verified Windows archive')
 fs.writeFileSync(destination,bytes,{flag:'wx',mode:0o600})
}
/** Always use a private, version-pinned runtime. uv obtains/checks the official
 * python-build-standalone build; it never installs a system interpreter or PATH shim. */
export async function ensureManagedPython(root:string,signal?:AbortSignal,progress?:RuntimeProgress):Promise<ManagedPython>{
 const target=uvTarget(),asset=UV_ASSETS[target],folder=path.join(root,'uv',UV_VERSION),uv=path.join(folder,process.platform==='win32'?'uv.exe':'uv'),env=privatePythonEnv(root)
 return withRuntimeLock(root,signal,async()=>{
  const stamp=path.join(folder,'installed.json')
  let valid=false;try{const meta=JSON.parse(fs.readFileSync(stamp,'utf8'));valid=meta.archiveSha256===asset.sha256&&meta.binarySha256===createHash('sha256').update(fs.readFileSync(uv)).digest('hex')}catch{}
  if(!valid){
   progress?.('downloading-uv');const archive=path.join(root,'downloads',asset.name)
   await verifiedDownload(`https://github.com/astral-sh/uv/releases/download/${UV_VERSION}/${asset.name}`,archive,asset.sha256,signal,progress)
   const stage=path.join(root,'uv-stage-'+randomUUID());fs.mkdirSync(stage,{recursive:true})
   try{
    if(process.platform==='win32')await extractWindowsUv(archive,path.join(stage,'uv.exe'))
    else await runRuntimeProgram('tar',['-xzf',archive,'-C',stage],{cwd:root,env,signal})
    if(signal?.aborted)throw new Error('Installation canceled')
    const source=path.join(stage,process.platform==='win32'?'uv.exe':`uv-${target}/uv`)
    if(!fs.statSync(source).isFile())throw new Error('uv executable missing from verified archive')
    fs.mkdirSync(folder,{recursive:true});const staged=uv+'.'+randomUUID()+'.tmp';fs.copyFileSync(source,staged);if(process.platform!=='win32')fs.chmodSync(staged,0o700);fs.renameSync(staged,uv);writeFileAtomic(stamp,JSON.stringify({archiveSha256:asset.sha256,binarySha256:createHash('sha256').update(fs.readFileSync(uv)).digest('hex')}))
   }finally{fs.rmSync(stage,{recursive:true,force:true})}
  }
  const uvVersion=(await runRuntimeProgram(uv,['--version'],{cwd:root,env,signal,timeoutMs:60_000})).trim()
  if(!uvVersion.startsWith('uv '+UV_VERSION+' ')&&uvVersion!=='uv '+UV_VERSION)throw new Error('Unexpected private uv version')
  progress?.('installing-python')
  await runRuntimeProgram(uv,['python','install',PYTHON_VERSION,'--no-bin'],{cwd:root,env,signal,timeoutMs:60*60_000,progress})
  const python=(await runRuntimeProgram(uv,['python','find','--managed-python',PYTHON_VERSION],{cwd:root,env,signal,timeoutMs:60_000})).trim()
  const relative=path.relative(path.join(root,'python'),python)
  if(!relative||path.isAbsolute(relative)||relative==='..'||relative.startsWith('..'+path.sep))throw new Error('uv returned a Python outside the private runtime')
  const version=(await runRuntimeProgram(python,['-I','-c','import sys;print(".".join(map(str,sys.version_info[:3])))'],{cwd:root,env,signal,timeoutMs:60_000})).trim()
  if(version!==PYTHON_VERSION)throw new Error('Unexpected private Python version')
  writeFileAtomic(path.join(root,'python-runtime.json'),JSON.stringify({python,version,uv:UV_VERSION},null,2))
  return{uv,python,version,env}
 })
}
