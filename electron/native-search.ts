import { serviceFetch } from './service-http'
import fs from 'node:fs'
import path from 'node:path'
import net from 'node:net'
import os from 'node:os'
import { spawn, type ChildProcess } from 'node:child_process'
import { createHash, randomBytes } from 'node:crypto'
import { appDataRoot } from './data-dir'
import { writeFileAtomic } from './atomic-file'
import { ensureManagedPython, privatePythonEnv, runRuntimeProgram, stopOwnedChild, verifiedDownload, withRuntimeLock, type RuntimeProgress } from './managed-python'
import { PYTHON_VERSION, SEARXNG_SOURCE } from './runtime-pins'
import { NATIVE_SEARCH_LOCK } from './native-search-lock'
import { NATIVE_SEARCH_COMPAT_VERSION, portableValkeySource, frozenSearxngVersion } from './native-search-compat'
export type NativeSearchPhase='not-installed'|'installing-python'|'installing-packages'|'starting'|'ready'|'stopped'|'error'
export interface NativeSearchState { phase:NativeSearchPhase; installed:boolean; pythonVersion:string; url:string|null; error?:string; transfer?:string; revision:string }
const lockHash=createHash('sha256').update(NATIVE_SEARCH_LOCK).digest('hex')
const revision=SEARXNG_SOURCE.commit.slice(0,12)+'-'+lockHash.slice(0,10)+'-'+PYTHON_VERSION+'-'+NATIVE_SEARCH_COMPAT_VERSION
/** Some wheel DLL loaders still have MAX_PATH limits even with long paths enabled.
 * Keep diagnostics with the project, but put deep Windows installs in a short,
 * per-user cache. Hash the absolute owner root so projects never share mutable envs.
 */
export function nativeSearchInstallPath(root:string,platform:NodeJS.Platform=process.platform,home=os.homedir()):string{
 const paths=platform==='win32'?path.win32:path.posix
 const normal=paths.join(root,'search','native',revision)
 if(platform!=='win32'||normal.length<=140)return normal
 const owner=createHash('sha256').update(paths.resolve(root).toLowerCase()).digest('hex').slice(0,20)
 return paths.join(home,'.oca','s',owner,revision)
}
export function nativeSearchPaths(root=appDataRoot()){
 const service=path.join(root,'search','native'),install=nativeSearchInstallPath(root)
 return{service,install,python:path.join(install,'env',process.platform==='win32'?'Scripts/python.exe':'bin/python'),marker:path.join(install,'installed.json'),receipt:path.join(service,'service.json'),log:path.join(service,'server.log')}
}
const UNZIP_SCRIPT=`import pathlib,sys,zipfile,stat
root=pathlib.Path(sys.argv[2]).resolve()
with zipfile.ZipFile(sys.argv[1]) as archive:
 entries=archive.infolist()
 if len(entries)>30000 or sum(item.file_size for item in entries)>512*1024*1024: raise RuntimeError('Source archive size limit exceeded')
 prefix='searxng-${SEARXNG_SOURCE.commit}/'
 required={'setup.py','setup.cfg','pyproject.toml','README.rst','requirements.txt','requirements-dev.txt','MANIFEST.in','LICENSE','LICENSE.txt'}
 for item in entries:
  if not item.filename.startswith(prefix): raise RuntimeError('Unexpected source archive root')
  relative=item.filename[len(prefix):]
  # POSIX server templates in utils/ contain colon filenames and symlinks.
  # They are not used by the private runtime and cannot be extracted on Windows.
  if not (relative.startswith('searx/') or relative in required): continue
  parts=pathlib.PurePosixPath(item.filename).parts
  if item.filename.startswith(('/', '\\\\')) or '..' in parts or ':' in item.filename or stat.S_ISLNK(item.external_attr>>16): raise RuntimeError('Unsafe runtime source archive member')
  archive.extract(item,root)
`
const WSGI_SCRIPT=`import json,os
from searx.webapp import app
from searx import settings

def application(environ,start_response):
 if environ.get('PATH_INFO')=='/__oca_health__':
  if environ.get('HTTP_X_OCA_INSTANCE')!=os.environ['OCA_SEARCH_INSTANCE']:
   start_response('403 Forbidden',[('Content-Type','application/json')]);return [b'{}']
  payload=json.dumps({'service':'oca-searxng','instance':os.environ['OCA_SEARCH_INSTANCE'],'json_api':'json' in settings['search']['formats']}).encode()
  start_response('200 OK',[('Content-Type','application/json'),('Content-Length',str(len(payload)))]);return [payload]
 return app(environ,start_response)
`
const RUNNER_SCRIPT=`import pathlib,sys,os
sys.path.insert(0,str(pathlib.Path(__file__).resolve().parent))
if __name__=='__main__':
 # libcurl on Windows encodes CA file paths using the ANSI code page. A user
 # profile may contain characters outside it. Read with Python's Unicode file
 # APIs and give curl an ASCII relative name in this private, fixed cwd.
 if os.name=='nt':
  import ssl,certifi
  candidates=[os.environ.get(key) for key in ('SSL_CERT_FILE','CURL_CA_BUNDLE','REQUESTS_CA_BUNDLE')]
  candidates.extend([ssl.get_default_verify_paths().cafile,certifi.where()])
  source=next(pathlib.Path(value) for value in candidates if value and pathlib.Path(value).is_file())
  target=pathlib.Path('oca-ca-bundle.pem')
  if source.resolve()!=target.resolve(): target.write_bytes(source.read_bytes())
  os.environ['SSL_CERT_FILE']=str(target)
  os.environ['CURL_CA_BUNDLE']=str(target)
 from granian import Granian
 from granian.constants import Interfaces
 Granian('oca_wsgi:application',interface=Interfaces.WSGI,address='127.0.0.1',port=int(sys.argv[1]),workers=1,log_access=False).serve()
`
function installed(root:string):boolean{const p=nativeSearchPaths(root);try{return JSON.parse(fs.readFileSync(p.marker,'utf8')).revision===revision&&fs.existsSync(p.python)}catch{return false}}
export function nativeSearchDetail(state:NativeSearchState,language:'ru'|'en'='ru'):string{
 const labels:Record<NativeSearchPhase,[string,string]>={
  'not-installed':['Локальный поиск установится автоматически. Docker и системный Python не нужны.','Local search will install automatically. Docker and system Python are not required.'],
  'installing-python':['Подготавливаем собственный Python…','Preparing a private Python runtime…'],
  'installing-packages':['Устанавливаем SearXNG и зависимости…','Installing SearXNG and dependencies…'],
  starting:['Запускаем локальный SearXNG…','Starting local SearXNG…'],ready:['Локальный SearXNG готов. JSON API работает.','Local SearXNG is ready. Its JSON API works.'],
  stopped:['Локальный поиск установлен и запустится при обращении.','Local search is installed and will start when needed.'],error:['Не удалось подготовить локальный поиск.','Local search could not be prepared.']}
 const ru=language==='ru'
 let detail=labels[state.phase][ru?0:1]
 if(state.transfer){
  const [kind,value]=state.transfer.split(':')
  if(kind==='retry')detail+=ru?` Повторная попытка ${value}.`:` Retry ${value}.`
  if(kind==='downloading'){
   const size=(Number(value)/1048576).toFixed(1)
   detail+=ru?` Скачано ${size} МиБ.`:` Downloaded ${size} MiB.`
  }
 }
 return detail+(state.error?' '+state.error:'')
}
export function nativeSearchEndpoint(root=appDataRoot()):string|null{
 try{const state=JSON.parse(fs.readFileSync(nativeSearchPaths(root).receipt,'utf8'));const url=new URL(state.url);return state.phase==='ready'&&state.revision===revision&&url.protocol==='http:'&&url.hostname==='127.0.0.1'&&url.port?url.origin:null}catch{return null}
}
export async function installNativeSearch(root:string,signal:AbortSignal,progress?:RuntimeProgress):Promise<string>{
 const paths=nativeSearchPaths(root)
 const report=(stage:NativeSearchPhase):RuntimeProgress=>(event,value)=>{
  const transfer=(event==='retry'||event==='downloading')&&value ? event+':'+value : undefined
  progress?.(stage,transfer)
 }
 progress?.('installing-python')
 const runtime=await ensureManagedPython(path.join(root,'runtimes'),signal,report('installing-python'))
 return withRuntimeLock(paths.service,signal,async()=>{
  if(installed(root)){try{await runRuntimeProgram(paths.python,['-I','-c','import searx,granian,lxml,curl_cffi'],{cwd:paths.install,env:runtime.env,signal,timeoutMs:120_000});return paths.python}catch(error){if(signal.aborted)throw error}}
  progress?.('installing-packages');fs.rmSync(paths.install,{recursive:true,force:true});fs.mkdirSync(paths.install,{recursive:true})
  const archive=path.join(root,'runtimes','downloads',`searxng-${SEARXNG_SOURCE.commit}.zip`)
  await verifiedDownload(SEARXNG_SOURCE.url,archive,SEARXNG_SOURCE.sha256,signal,report('installing-packages'))
  progress?.('installing-packages')
  await runRuntimeProgram(runtime.python,['-I','-c',UNZIP_SCRIPT,archive,path.join(paths.install,'source')],{cwd:paths.install,env:runtime.env,signal})
  await runRuntimeProgram(runtime.uv,['venv','--managed-python','--python',runtime.python,path.join(paths.install,'env')],{cwd:paths.install,env:runtime.env,signal})
  const requirements=path.join(paths.install,'requirements.lock');writeFileAtomic(requirements,NATIVE_SEARCH_LOCK)
  await runRuntimeProgram(runtime.uv,['pip','install','--python',paths.python,'--require-hashes','--only-binary',':all:','--index-url','https://pypi.org/simple','-r',requirements],{cwd:paths.install,env:runtime.env,signal,timeoutMs:60*60_000,progress:()=>progress?.('installing-packages')})
  const source=path.join(paths.install,'source','searxng-'+SEARXNG_SOURCE.commit)
  writeFileAtomic(path.join(source,'searx','version_frozen.py'),frozenSearxngVersion(SEARXNG_SOURCE.commit))
  const valkeySource=path.join(source,'searx','valkeydb.py')
  fs.writeFileSync(valkeySource,portableValkeySource(fs.readFileSync(valkeySource,'utf8')))
  await runRuntimeProgram(runtime.uv,['pip','install','--python',paths.python,'--no-deps','--no-build-isolation',source],{cwd:paths.install,env:runtime.env,signal,timeoutMs:10*60_000,progress:()=>progress?.('installing-packages')})
  await runRuntimeProgram(paths.python,['-I','-c','import searx,granian,lxml,curl_cffi;print("RUNTIME_OK")'],{cwd:paths.install,env:runtime.env,signal,timeoutMs:120_000})
  writeFileAtomic(paths.marker,JSON.stringify({revision,python:runtime.version,source:SEARXNG_SOURCE.commit,sourceSha256:SEARXNG_SOURCE.sha256,requirementsSha256:lockHash,compatibility:NATIVE_SEARCH_COMPAT_VERSION},null,2))
  return paths.python
 })
}
export class NativeSearchService{
 private child:ChildProcess|null=null
 private pending:Promise<string>|null=null
 private controller:AbortController|null=null
 private token=''
 private current:NativeSearchState
 constructor(readonly root:string,private prepare=installNativeSearch,private launch:typeof spawn=spawn){this.current={phase:installed(root)?'stopped':'not-installed',installed:installed(root),pythonVersion:PYTHON_VERSION,url:null,revision}}
 get active():boolean{return this.pending!==null||this.child!==null}
 snapshot():NativeSearchState{return{...this.current}}
 private update(phase:NativeSearchPhase,progress?:RuntimeProgress,error?:string){
  this.current={phase,installed:installed(this.root),pythonVersion:PYTHON_VERSION,url:phase==='ready'?this.current.url:null,revision,...(error?{error}: {})}
  writeFileAtomic(nativeSearchPaths(this.root).receipt,JSON.stringify(this.current,null,2));progress?.(phase,error)
 }
 async probe():Promise<boolean>{
  if(!this.child||this.child.exitCode!==null||!this.current.url)return false
  try{const response=await serviceFetch(this.current.url+'/__oca_health__',{headers:{'X-OCA-Instance':this.token},signal:AbortSignal.timeout(2500)});if(!response.ok)return false;const body=await response.json();return body.service==='oca-searxng'&&body.instance===this.token&&body.json_api===true}catch{return false}
 }
 ensure(progress?:RuntimeProgress):Promise<string>{
  if(this.pending)return this.pending
  const controller=new AbortController();this.controller=controller
  this.pending=this.start(controller,progress).finally(()=>{this.pending=null})
  return this.pending
 }
 private async start(controller:AbortController,progress?:RuntimeProgress):Promise<string>{
  if(await this.probe())return this.current.url!
  if(this.child){await stopOwnedChild(this.child);this.child=null}
  try{
   if(controller.signal.aborted)throw new Error('Local search startup canceled')
   const python=await this.prepare(this.root,controller.signal,(phase,transfer)=>{
    const stage=phase==='installing-python'?'installing-python':'installing-packages'
    if(this.current.phase!==stage)this.update(stage,progress)
    else {
     this.current.transfer=transfer
     progress?.(stage,transfer)
    }
   })
   if(controller.signal.aborted)throw new Error('Local search startup canceled')
   const p=nativeSearchPaths(this.root);fs.mkdirSync(p.install,{recursive:true});fs.mkdirSync(path.join(p.service,'data'),{recursive:true})
   this.token=randomBytes(32).toString('hex')
   const socket=net.createServer();await new Promise<void>((resolve,reject)=>{socket.once('error',reject);socket.listen(0,'127.0.0.1',resolve)})
   const port=(socket.address() as net.AddressInfo).port;await new Promise<void>((resolve,reject)=>socket.close(error=>error?reject(error):resolve()))
   writeFileAtomic(path.join(p.install,'oca_wsgi.py'),WSGI_SCRIPT);writeFileAtomic(path.join(p.install,'run-search.py'),RUNNER_SCRIPT)
   const engines=['google','bing','duckduckgo','brave','wikipedia']
   writeFileAtomic(path.join(p.install,'settings.yml'),`use_default_settings:\n  engines:\n    keep_only: ${JSON.stringify(engines)}\ngeneral:\n  enable_metrics: false\nserver:\n  bind_address: "127.0.0.1"\n  port: ${port}\n  secret_key: "${randomBytes(32).toString('hex')}"\n  limiter: false\n  public_instance: false\nsearch:\n  formats: [html, json]\nengines:\n${engines.map(name=>`  - name: ${name}\n    disabled: false`).join('\n')}\n`)
   this.update('starting',progress)
   let tail=''
   const child=this.launch(python,['-I',path.join(p.install,'run-search.py'),String(port)],{cwd:p.install,env:privatePythonEnv(path.join(this.root,'runtimes'),{SEARXNG_SETTINGS_PATH:path.join(p.install,'settings.yml'),SEARXNG_DATA_PATH:path.join(p.service,'data'),OCA_SEARCH_INSTANCE:this.token}),windowsHide:true,detached:process.platform!=='win32',stdio:['ignore','pipe','pipe']})
   this.child=child;this.current.url=`http://127.0.0.1:${port}`
   const record=(chunk:Buffer)=>{tail=(tail+chunk.toString('utf8')).slice(-8000);try{if(fs.existsSync(p.log)&&fs.statSync(p.log).size>2*1024*1024)fs.renameSync(p.log,p.log+'.previous');fs.appendFileSync(p.log,chunk)}catch{}}
   child.stdout!.on('data',record);child.stderr!.on('data',record)
   let launchError:Error|undefined;child.once('error',error=>{launchError=error})
   child.once('close',code=>{if(this.child===child){this.child=null;this.update('error',undefined,launchError?.message??`Local search exited (${code}). ${tail.slice(-1000)}`)}})
   const deadline=Date.now()+180_000;let lastProgress=0
   while(Date.now()<deadline){
    if(controller.signal.aborted)throw new Error('Local search startup canceled')
    if(launchError||child.exitCode!==null||!this.child)throw new Error(launchError?.message??`Local search exited during startup. ${tail.slice(-2000)}`)
    if(await this.probe()){const url=this.current.url!;this.update('ready',progress);return url}
    if(Date.now()-lastProgress>5000){lastProgress=Date.now();progress?.('starting')}
    await new Promise(r=>setTimeout(r,250))
   }
   throw new Error('Local search did not become ready in 180 seconds. '+tail.slice(-2000))
  }catch(error:any){
   const failedPhase=this.current.phase
   if(this.child){await stopOwnedChild(this.child);this.child=null}
   const message=`Local search [${failedPhase}]: ${String(error.message??error)}. Diagnostics: ${nativeSearchPaths(this.root).receipt}`
   this.update('error',progress,message);throw new Error(message,{cause:error})
  }
 }
 async stop():Promise<void>{
  this.controller?.abort();const child=this.child;this.child=null
  if(child)await stopOwnedChild(child)
  await this.pending?.catch(()=>{});this.update(installed(this.root)?'stopped':'not-installed')
 }
}
const services=new Map<string,NativeSearchService>(),leases=new Map<string,number>()
export function nativeSearchService(root=appDataRoot()):NativeSearchService{root=path.resolve(root);let service=services.get(root);if(!service){service=new NativeSearchService(root);services.set(root,service)}return service}
export const stopNativeSearch=()=>nativeSearchService().stop()
export const nativeSearchActive=()=>nativeSearchService().active
export function acquireNativeSearchLease(root=appDataRoot()):()=>Promise<void>{root=path.resolve(root);leases.set(root,(leases.get(root)??0)+1);let released=false;return async()=>{if(released)return;released=true;const count=(leases.get(root)??1)-1;if(count>0)leases.set(root,count);else{leases.delete(root);await nativeSearchService(root).stop()}}}
