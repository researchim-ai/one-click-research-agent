// Real installer/server check, independent of Electron UI, system Python and GPU.
// Downloads only official pinned artifacts; use --root to retain the private cache.
const fs=require('node:fs'),path=require('node:path'),os=require('node:os'),assert=require('node:assert/strict')
const electronMode=process.argv.includes('--electron')
if(electronMode&&!process.versions.electron){
 const env={...process.env};delete env.ELECTRON_RUN_AS_NODE
 const args=process.argv.slice(2),temporaryRoot=args.includes('--root')?null:fs.mkdtempSync(path.join(os.tmpdir(),'oca-native-search-'))
 if(temporaryRoot)args.push('--root',temporaryRoot)
 const result=require('node:child_process').spawnSync(require('electron'),[...(process.platform==='linux'?['--no-sandbox']:[]),__filename,...args],{env,stdio:'inherit',timeout:30*60*1000})
 if(temporaryRoot)fs.rmSync(temporaryRoot,{recursive:true,force:true})
 if(result.error)console.error(result.error.message)
 process.exit(result.status??1)
}
const electron=electronMode?require('electron'):null
const rootIndex=process.argv.indexOf('--root'),root=rootIndex<0?fs.mkdtempSync(path.join(os.tmpdir(),'oca-native-search-')):path.resolve(process.argv[rootIndex+1])
const bundleIndex=process.argv.indexOf('--runtime-bundle')
assert.ok(bundleIndex<0||process.argv[bundleIndex+1],'--runtime-bundle requires a prebuilt runtime bundle')
const temp=fs.mkdtempSync(path.join(os.tmpdir(),'oca-native-check-')),bundle=bundleIndex<0?path.join(temp,'native.cjs'):path.resolve(process.argv[bundleIndex+1])
process.env.OCA_DATA_DIR=path.join(root,'checker-state')
if(bundleIndex<0){
 const toolEntry=process.argv.includes('--tool-query')?`export {executeToolAsync} from ${JSON.stringify(path.resolve(__dirname,'../electron/tools.ts'))}; export {withWebSearchRuntime} from ${JSON.stringify(path.resolve(__dirname,'../electron/searxng.ts'))}; export {load,withRunConfig} from ${JSON.stringify(path.resolve(__dirname,'../electron/config.ts'))};`:''
 const entry=`export {NativeSearchService,nativeSearchPaths} from ${JSON.stringify(path.resolve(__dirname,'../electron/native-search.ts'))}; export {runRuntimeProgram,privatePythonEnv,setRuntimeDownloadFetch} from ${JSON.stringify(path.resolve(__dirname,'../electron/managed-python.ts'))}; export {serviceFetch} from ${JSON.stringify(path.resolve(__dirname,'../electron/service-http.ts'))}; export {normalizeSearxngResults} from ${JSON.stringify(path.resolve(__dirname,'../electron/web-search-results.ts'))}; ${toolEntry}`
 require('esbuild').buildSync({stdin:{contents:entry,resolveDir:__dirname,loader:'ts'},outfile:bundle,bundle:true,platform:'node',format:'cjs',...(toolEntry?{packages:'external',banner:{js:`var require = require('node:module').createRequire(${JSON.stringify(path.resolve(__dirname,'../package.json'))});`}}:{})})
}
const runtime=require(bundle)
const {NativeSearchService,nativeSearchPaths,runRuntimeProgram,privatePythonEnv,setRuntimeDownloadFetch,serviceFetch,normalizeSearxngResults}=runtime,service=new NativeSearchService(root)
// Chromium keeps its Windows profile locked until app.exit(). Keep it outside
// the short-lived bundle directory; otherwise cleanup masks the actual result.
if(electron){
 const profile=path.join(root,'.electron-check-profile');fs.mkdirSync(profile,{recursive:true});electron.app.setPath('userData',profile)
}
let canceled=false
const cancel=()=>{canceled=true;void service.stop()};process.once('SIGINT',cancel);process.once('SIGTERM',cancel)
;(async()=>{
 let first,lastPhase=''
 try{
  if(electron){await electron.app.whenReady();setRuntimeDownloadFetch((url,init)=>electron.net.fetch(url,init))}
  const url=await service.ensure(phase=>{if(phase!==lastPhase){lastPhase=phase;process.stdout.write('native-search: '+phase+'\n')}});first=url
  assert.equal(await service.probe(),true)
  const paths=nativeSearchPaths(root)
  const compatibility=await runRuntimeProgram(paths.python,['-I',path.join(__dirname,'check-searxng-compat.py')],{cwd:paths.install,env:privatePythonEnv(path.join(root,'runtimes'),{SEARXNG_SETTINGS_PATH:path.join(paths.install,'settings.yml'),SEARXNG_DATA_PATH:path.join(paths.service,'data'),...(process.platform==='win32'?{SSL_CERT_FILE:'oca-ca-bundle.pem',CURL_CA_BUNDLE:'oca-ca-bundle.pem'}:{})}),timeoutMs:60000})
  assert.ok(compatibility.includes('SEARXNG_WITHOUT_PWD_OK'))
  assert.ok(compatibility.includes('SEARXNG_WITHOUT_GIT_OK'))
  process.stdout.write('native-search: missing-POSIX-account compatibility verified\n')
  const config=await serviceFetch(url+'/config',{signal:AbortSignal.timeout(30000)});assert.equal(config.status,200);assert.ok(Array.isArray((await config.json()).engines))
  // Empty engine set validates /search JSON formatting without depending on public
  // search providers, CAPTCHA, API credentials or external query results in CI.
  const result=await serviceFetch(url+'/search?q=oca-runtime-validation&format=json&engines=__oca_no_external_engine__',{signal:AbortSignal.timeout(30000)})
  assert.equal(result.status,200);assert.ok(Array.isArray((await result.json()).results))
  const liveQueryIndex=process.argv.indexOf('--live-query')
  let liveSearch=null
  if(liveQueryIndex>=0){
   const query=process.argv[liveQueryIndex+1];assert.ok(query,'--live-query requires a query')
   const response=await serviceFetch(url+'/search?q='+encodeURIComponent(query)+'&format=json',{signal:AbortSignal.timeout(60000)})
   assert.equal(response.status,200)
   const data=await response.json(),usable=normalizeSearxngResults(data.results,100)
   assert.ok(usable.length>0,'Live search returned no usable HTTP(S) results')
   liveSearch={query,count:usable.length,rawCount:data.results.length,results:usable.slice(0,5).map(r=>({title:r.title,url:r.url,engines:r.engines})),unresponsiveEngines:data.unresponsive_engines??[]}
   process.stdout.write('native-search: live search returned '+usable.length+' usable results\n')
  }
  const toolQueryIndex=process.argv.indexOf('--tool-query')
  let productionTool=null
  if(toolQueryIndex>=0){
   const query=process.argv[toolQueryIndex+1];assert.ok(query,'--tool-query requires a query')
   const conf={...runtime.load(),webSearchProvider:'native-searxng',searxngBaseUrl:null}
   const status={provider:'native-searxng',effectiveBaseUrl:url,healthy:true}
   const output=await runtime.withRunConfig(conf,()=>runtime.withWebSearchRuntime({ensure:async()=>status,nativeUrl:url},()=>runtime.executeToolAsync('search_web',{query,max_results:5},root)))
   assert.ok(!output.startsWith('Error:')&&/URL: https?:\/\//.test(output),'Production search_web failed: '+output)
   productionTool={query,tool:'search_web',output};process.stdout.write('native-search: production search_web passed\n')
  }
  await service.stop();assert.equal(await service.probe(),false)
  await assert.rejects(serviceFetch(url+'/__oca_health__',{signal:AbortSignal.timeout(2000)}))
  // Reuse must not run pip installation or redownload source archives.
  const phases=[];const second=await service.ensure(phase=>phases.push(phase));assert.equal(await service.probe(),true);assert.ok(!phases.includes('installing-packages'))
  await service.stop();assert.equal(await service.probe(),false)
  if(process.platform==='win32'){
   const libraries=path.join(paths.install,'env','Lib','site-packages','curl_cffi.libs')
   const dlls=fs.readdirSync(libraries).filter(name=>name.endsWith('.dll'))
   assert.ok(dlls.length>0,'Missing curl_cffi DLL dependencies')
   for(const name of dlls)assert.ok(path.join(libraries,name).length<240,'Windows DLL path has insufficient MAX_PATH headroom: '+name)
  }
  const summary={platform:process.platform,arch:process.arch,electron:process.versions.electron??null,downloadTransport:electron?'chromium':'node',python:service.snapshot().pythonVersion,installPath:paths.install,systemPythonUsed:false,dockerUsed:false,withoutPosixAccountModule:'ok',withoutSystemGit:'ok',jsonApi:'ok',liveSearch,productionTool,restartFromInstalledEnvironment:'ok',ownedServerStopped:true,canceled,root}
  fs.writeFileSync(path.join(root,'native-search-check.json'),JSON.stringify(summary,null,2));process.stdout.write(JSON.stringify(summary)+'\n')
 }finally{await service.stop();process.removeListener('SIGINT',cancel);process.removeListener('SIGTERM',cancel);fs.rmSync(temp,{recursive:true,force:true});if(rootIndex<0&&!electron)fs.rmSync(root,{recursive:true,force:true})}
})().catch(error=>{console.error(error.message);process.exitCode=1}).finally(()=>{if(electron)electron.app.exit(process.exitCode||0)})
