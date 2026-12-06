// Real installer/server check, independent of Electron UI, system Python and GPU.
// Downloads only official pinned artifacts; use --root to retain the private cache.
const fs=require('node:fs'),path=require('node:path'),os=require('node:os'),assert=require('node:assert/strict')
const rootIndex=process.argv.indexOf('--root'),root=rootIndex<0?fs.mkdtempSync(path.join(os.tmpdir(),'oca-native-search-')):path.resolve(process.argv[rootIndex+1])
const temp=fs.mkdtempSync(path.join(os.tmpdir(),'oca-native-check-')),bundle=path.join(temp,'native.cjs')
require('esbuild').buildSync({entryPoints:[path.resolve(__dirname,'../electron/native-search.ts')],outfile:bundle,bundle:true,platform:'node',format:'cjs'})
const {NativeSearchService}=require(bundle),service=new NativeSearchService(root)
let canceled=false
const cancel=()=>{canceled=true;void service.stop()};process.once('SIGINT',cancel);process.once('SIGTERM',cancel)
;(async()=>{
 let first,lastPhase=''
 try{
  const url=await service.ensure(phase=>{if(phase!==lastPhase){lastPhase=phase;process.stdout.write('native-search: '+phase+'\n')}});first=url
  assert.equal(await service.probe(),true)
  const config=await fetch(url+'/config');assert.equal(config.status,200);assert.ok(Array.isArray((await config.json()).engines))
  // Empty engine set validates /search JSON formatting without depending on public
  // search providers, CAPTCHA, API credentials or external query results in CI.
  const result=await fetch(url+'/search?q=oca-runtime-validation&format=json&engines=__oca_no_external_engine__',{signal:AbortSignal.timeout(30000)})
  assert.equal(result.status,200);assert.ok(Array.isArray((await result.json()).results))
  await service.stop();assert.equal(await service.probe(),false)
  await assert.rejects(fetch(url+'/__oca_health__',{signal:AbortSignal.timeout(2000)}))
  // Reuse must not run pip installation or redownload source archives.
  const phases=[];const second=await service.ensure(phase=>phases.push(phase));assert.equal(await service.probe(),true);assert.ok(!phases.includes('installing-packages'))
  await service.stop();assert.equal(await service.probe(),false)
  const summary={platform:process.platform,arch:process.arch,python:service.snapshot().pythonVersion,systemPythonUsed:false,dockerUsed:false,jsonApi:'ok',restartFromInstalledEnvironment:'ok',ownedServerStopped:true,canceled,root}
  fs.writeFileSync(path.join(root,'native-search-check.json'),JSON.stringify(summary,null,2));process.stdout.write(JSON.stringify(summary)+'\n')
 }finally{await service.stop();process.removeListener('SIGINT',cancel);process.removeListener('SIGTERM',cancel);fs.rmSync(temp,{recursive:true,force:true});if(rootIndex<0)fs.rmSync(root,{recursive:true,force:true})}
})().catch(error=>{console.error(error.message);process.exitCode=1})
