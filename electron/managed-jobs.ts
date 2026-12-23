import { blockedCommand, commandDenied, commandEnv } from './command-security'
import fs from 'node:fs'
import path from 'node:path'
import os from 'node:os'
import { randomUUID, createHash } from 'node:crypto'
const fingerprintBytes=(bytes:Buffer)=>createHash('sha256').update(bytes).digest('hex')
import { execFileSync } from 'node:child_process'
import { runShellCommand, withCommandRuntime, formatCommandResult, type CommandProcessEvent } from './command-runner'
import { workspaceFile, fingerprint } from './workspace-files'
import { writeFileAtomic } from './atomic-file'

export interface JobInput { command:string; working_directory?:string; description?:string; timeout_ms?:number; experiment_id?:string; seed?:number; inputs?:string[]; config_paths?:string[]; metrics_path?:string }
export interface JobSnapshot {
  id:string; runId:string; sessionId:string; description:string; command:string; cwd:string; status:'running'|'succeeded'|'failed'|'canceled'; startedAt:number; endedAt?:number
  elapsedMs:number; stdout:string; stderr:string; artifactDir:string; exitCode?:number; error?:string
}
interface Job { snapshot:JobSnapshot; controller:AbortController; done:Promise<void>; manifest:Record<string,unknown>; result?:string }
/** Jobs belong to this engine run. They never escape cancellation or survive worker
 * termination deliberately. Historical manifests remain readable, not PID-based controls. */
export class ManagedJobs {
  private jobs=new Map<string,Job>()
  private closing=false
  private metricsPaths=new Set<string>()
  constructor(private workspace:string,private runId:string,private sessionId:string,private signal:AbortSignal,
    private onProcess?: (event:CommandProcessEvent)=>void, private onUpdate?: (job:JobSnapshot)=>void){}
  start(input:JobInput):string{
    if(blockedCommand(input.command))throw new Error(commandDenied)
    if(this.closing||this.signal.aborted)throw new Error('Run is stopping')
    if(!input.command?.trim())throw new Error('Command is required')
    if([...this.jobs.values()].filter(j=>j.snapshot.status==='running').length>=2)throw new Error('At most two concurrent jobs per run')
    if(this.jobs.size>=20)throw new Error('At most 20 jobs per run')
    const timeout=input.timeout_ms??3600000;if(!Number.isInteger(timeout)||timeout<1||timeout>86400000)throw new Error('Job timeout must be 1–86400000 ms')
    const cwd=workspaceFile(this.workspace,input.working_directory??'.'),id=randomUUID(),rel=`.agent/jobs/${id}`,folder=workspaceFile(this.workspace,rel)
    if(!fs.statSync(cwd).isDirectory())throw new Error('Working directory must be a directory')
    const inputs=(input.inputs??[]).map(name=>({path:name,...fingerprint(workspaceFile(this.workspace,name))}))
    const configs=(input.config_paths??[]).map(name=>({path:name,...fingerprint(workspaceFile(this.workspace,name))}))
    const metricsPath=input.metrics_path?workspaceFile(this.workspace,input.metrics_path):undefined
    if(metricsPath&&this.metricsPaths.has(metricsPath))throw new Error('metrics_path is already reserved by another job')
    if(metricsPath&&fs.existsSync(metricsPath))throw new Error('metrics_path already exists; choose a fresh output file to avoid stale results')
    fs.mkdirSync(folder,{recursive:true})
    const git=(args:string[])=>{try{return execFileSync('git',args,{cwd:this.workspace,env:commandEnv(process.env),encoding:'utf8',timeout:3000,maxBuffer:64000,windowsHide:true,stdio:['ignore','pipe','ignore']}).trim()}catch{return null}}
    const dependencies=['package-lock.json','requirements.txt','poetry.lock','uv.lock','environment.yml','Cargo.lock'].filter(p=>fs.existsSync(path.join(cwd,p))).map(p=>({path:path.relative(this.workspace,path.join(cwd,p)),...fingerprint(workspaceFile(this.workspace,path.relative(this.workspace,path.join(cwd,p))))}))
    const startedAt=Date.now(),controller=new AbortController(),snapshot:JobSnapshot={id,runId:this.runId,sessionId:this.sessionId,description:input.description??'Background command',command:input.command,cwd:path.relative(this.workspace,cwd)||'.',status:'running',startedAt,elapsedMs:0,stdout:'',stderr:'',artifactDir:rel}
    const manifest:Record<string,unknown>={schemaVersion:1,...snapshot,experimentId:input.experiment_id,seed:input.seed,seedNote:'Recorded parameter; the command must actually use this seed.',inputs,configs,dependencies,
      environment:{platform:process.platform,arch:process.arch,osRelease:os.release(),node:process.versions.node},git:{head:git(['rev-parse','HEAD']),status:git(['-c','core.fsmonitor=false','status','--porcelain','--untracked-files=no'])},metricsPath:input.metrics_path,
      reproducibilityNote:'Hashes describe captured files, not a hermetic environment. Installed Python/package versions are not inferred from lockfiles.'}
    const job:Job={snapshot,controller,manifest,done:Promise.resolve()};this.jobs.set(id,job)
    const persist=()=>{writeFileAtomic(path.join(folder,'manifest.json'),JSON.stringify({...manifest,...snapshot},null,2));this.onUpdate?.({...snapshot})}
    if(metricsPath)this.metricsPaths.add(metricsPath)
    try { persist() } catch (error) { this.jobs.delete(id); throw error }
    const abort=()=>controller.abort();this.signal.addEventListener('abort',abort,{once:true})
    job.done=(async()=>{
      try{
        const result=await withCommandRuntime({signal:controller.signal,onProcess:this.onProcess,
          onOutput:(stream,chunk)=>fs.appendFileSync(path.join(folder,stream+'.log'),chunk),
          onProgress:p=>{Object.assign(snapshot,{elapsedMs:p.elapsedMs,stdout:p.stdout,stderr:p.stderr});persist()}},()=>runShellCommand(input.command,{cwd,timeoutMs:timeout,env:{...process.env,FORCE_COLOR:'0'}}))
        manifest.inputsUnchanged=inputs.every(item=>{try{return fingerprint(workspaceFile(this.workspace,item.path)).sha256===item.sha256}catch{return false}})
        manifest.configsUnchanged=configs.every(item=>{try{return fingerprint(workspaceFile(this.workspace,item.path)).sha256===item.sha256}catch{return false}})
        manifest.commandExitCode=result.code;snapshot.exitCode=result.code;snapshot.status=result.canceled?'canceled':result.code===0?'succeeded':'failed';job.result=formatCommandResult(result)
        writeFileAtomic(path.join(folder,'command-result.txt'),job.result)
        if(metricsPath&&result.code===0){
          if(fs.statSync(metricsPath).size>65536)throw new Error('Metrics file exceeds 64 KiB')
          const bytes=fs.readFileSync(workspaceFile(this.workspace,input.metrics_path!)),metrics=JSON.parse(bytes.toString('utf8'))
          if(!metrics||typeof metrics!=='object'||Array.isArray(metrics))throw new Error('Metrics must be a JSON object')
          const current=fingerprint(metricsPath);if(current.sha256!==fingerprintBytes(bytes))throw new Error('Metrics changed while reading')
          manifest.metrics=metrics;manifest.metricsFingerprint=current
          writeFileAtomic(path.join(folder,'metrics.json'),JSON.stringify(metrics,null,2))
        }
      }catch(e:any){snapshot.status=controller.signal.aborted?'canceled':'failed';snapshot.error=String(e.message??e);snapshot.exitCode=-1;job.result=`Exit code: -1\nError: ${snapshot.error}`}
      finally{this.signal.removeEventListener('abort',abort);snapshot.endedAt=Date.now();snapshot.elapsedMs=snapshot.endedAt-startedAt;writeFileAtomic(path.join(folder,'result.txt'),job.result??'Exit code: -1\nError: No job result');persist()}
    })()
    void job.done.catch(() => {}) // awaited by wait/dispose; never an unhandled rejection
    return JSON.stringify({...snapshot,note:'Started only. Await wait_job for actual completion. Jobs stop on cancellation, run end or app exit; they do not survive restart.'},null,2)
  }
  private get(id:string){const job=this.jobs.get(id);if(!job)throw new Error('Unknown job_id in this run');return job}
  status(id:string):string{return JSON.stringify(this.get(id).snapshot,null,2)}
  list():string{return JSON.stringify([...this.jobs.values()].map(j=>j.snapshot),null,2)}
  get running():string[]{return [...this.jobs.values()].filter(j=>j.snapshot.status==='running').map(j=>j.snapshot.id)}
  async wait(id:string,waitMs=60000):Promise<string>{
    const job=this.get(id);if(!Number.isInteger(waitMs)||waitMs<1||waitMs>60000)throw new Error('wait_ms must be 1–60000')
    let timer:ReturnType<typeof setTimeout>|undefined
    try{await Promise.race([job.done,new Promise<void>(resolve=>{timer=setTimeout(resolve,waitMs)})])}finally{if(timer)clearTimeout(timer)}
    return job.snapshot.status==='running'?this.status(id):`${job.result}\n[Job ${id}; status: ${job.snapshot.status}; artifacts: ${job.snapshot.artifactDir}]`
  }
  async cancel(id:string):Promise<string>{const job=this.get(id);job.controller.abort();await job.done;return this.status(id)}
  async finish():Promise<void>{await Promise.all([...this.jobs.values()].map(j=>j.done))}
  async dispose():Promise<void>{this.closing=true;for(const j of this.jobs.values())if(j.snapshot.status==='running')j.controller.abort();await this.finish()}
  compare(ids:string[],metric:string,direction:'min'|'max'):string{
    if(ids.length<2||ids.length>12||new Set(ids).size!==ids.length)throw new Error('Select 2–12 distinct jobs')
    const jobs=ids.map(id=>this.get(id));if(jobs.some(j=>j.snapshot.status!=='succeeded'))throw new Error('Compare only successful completed jobs')
    const values=jobs.map(j=>{const value=(j.manifest.metrics as any)?.[metric];if(typeof value!=='number'||!Number.isFinite(value))throw new Error('Each job must have the same finite numeric metric');return{job_id:j.snapshot.id,value}})
    const conditions=jobs.map(j=>JSON.stringify({seed:j.manifest.seed,inputs:j.manifest.inputs})),controlled=conditions.every(c=>c===conditions[0])&&(jobs[0].manifest.inputs as any[]).length>0&&jobs.every(j=>j.manifest.seed!==undefined&&j.manifest.inputsUnchanged===true&&j.manifest.configsUnchanged===true)
    values.sort((a,b)=>direction==='max'?b.value-a.value:a.value-b.value)
    return JSON.stringify({metric,direction,ranking:values,matchingRecordedInputsAndSeed:controlled,note:controlled?'Recorded inputs and seed match; inspect configs, implementation and evaluation protocol before drawing conclusions.':'Conditions are incomplete or differ. This ranking does not establish an improvement.'},null,2)
  }
}
