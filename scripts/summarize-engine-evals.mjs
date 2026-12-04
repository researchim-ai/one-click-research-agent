#!/usr/bin/env node
import fs from 'node:fs/promises'
import path from 'node:path'

const options = {}
for (let i=2;i<process.argv.length;i+=2) {
  if (!['--root','--output'].includes(process.argv[i]) || !process.argv[i+1]) throw new Error('Use --root REPORTS_DIRECTORY --output SUMMARY.json')
  options[process.argv[i]]=process.argv[i+1]
}
if (!options['--root'] || !options['--output']) throw new Error('Use --root REPORTS_DIRECTORY --output SUMMARY.json')
const root=path.resolve(options['--root']), rows=[]
let hardware=null, target=null
const median=values=>{const a=[...values].sort((a,b)=>a-b),n=a.length;return n?(a[Math.floor(n/2)]+a[Math.floor((n-1)/2)])/2:null}
const responseSummary=response=>({timings:response.timings,wallMs:response.elapsedMs,promptTokens:response.usage?.prompt_tokens})
for (const entry of (await fs.readdir(root,{withFileTypes:true})).sort((a,b)=>a.name.localeCompare(b.name))) {
  if (!entry.isDirectory()) continue
  const file=path.join(root,entry.name,'results.json')
  const source=await fs.readFile(file,'utf8').catch(e=>{if(e.code==='ENOENT')return null;throw e})
  if (!source) continue
  const report=JSON.parse(source)
  hardware??=report.hardware;target??=path.basename(report.model)
  for (const profile of report.profiles) {
    if (profile.status==='running') continue
    const directory=path.join(root,entry.name,profile.name)
    const telemetry=await fs.readFile(path.join(directory,'gpu-telemetry.jsonl'),'utf8').catch(e=>{if(e.code==='ENOENT')return '';throw e})
    const samples=telemetry.trim()?telemetry.trim().split('\n').flatMap(line=>JSON.parse(line).gpus):[]
    const indices=[...new Set(samples.map(g=>g.index))].sort((a,b)=>a-b)
    const log=await fs.readFile(path.join(directory,'server.log'),'utf8').catch(e=>{if(e.code==='ENOENT')return '';throw e})
    const decode=profile.cases.filter(c=>c.name.startsWith('decode-')&&c.status==='passed')
    const rates=decode.map(c=>c.response?.timings?.predicted_per_second).filter(Number.isFinite)
    rows.push({
      id:entry.name,profile:profile.name,status:profile.status,performanceOnly:Boolean(report.performanceOnly),ctx:report.ctx,
      launch:profile.launch,environment:profile.environment,decodeTokensPerSecond:rates,decodeMedian:median(rates),
      decodeWorkloadsWallMs:decode.reduce((sum,c)=>sum+c.response.elapsedMs,0),
      maxObservedTemperatureC:samples.length?Math.max(...samples.map(g=>g.temperature)):null,
      observedDeviceMemoryMiB:Object.fromEntries(indices.map(i=>[i,Math.max(...samples.filter(g=>g.index===i).map(g=>g.usedMiB))])),
      observedMinFreeMiB:Object.fromEntries(indices.map(i=>[i,Math.min(...samples.filter(g=>g.index===i).map(g=>g.freeMiB))])),
      backendRuntime:profile.backendRuntime??{
        flashAttentionKernels:log.match(/FA_QUANTS = ([^ |\n]+)/)?.[1]?.split(',')??null,
        offloadedLayers:[...log.matchAll(/offloaded (\d+)\/(\d+) layers to GPU/g)].map(m=>({offloaded:Number(m[1]),total:Number(m[2])})),
        fallbackWarnings:[...new Set(log.split('\n').filter(l=>/no FlashAttention.*kernel|converting K and V|using host copies|fallback.*CPU|falling back.*CPU/i.test(l)))],
      },
      cases:profile.cases.map(c=>({name:c.name,status:c.status,
        ...Object.fromEntries(['completed','bursts','elapsedMs','error'].filter(k=>k in c).map(k=>[k,c[k]])),
        ...(c.result?{agentElapsedMs:c.result.elapsedMs}:{}),...(c.response?responseSummary(c.response):{}),
        ...(c.warm?{warm:{...responseSummary(c.warm.response),cachedTokens:c.warm.cachedTokens,parsed:c.warm.parsed,passed:c.warm.passed}}:{}),
      })),
      rawReport:path.relative(process.cwd(),file),startedAt:report.startedAt,finishedAt:report.finishedAt,
      modelSha256:report.modelSha256,draftSha256:report.draftSha256,version:report.version,testCodeSha256:report.testCodeSha256,
      ...(profile.error?{error:profile.error}:{}),...(profile.safetyFailure?{safetyFailure:profile.safetyFailure}:{}),
    })
  }
}
await fs.writeFile(path.resolve(options['--output']),JSON.stringify({date:path.basename(root),hardware,target,
  method:'Three distinct fixed prompts, greedy, 256 output tokens each. Medians describe different tasks, not confidence intervals. Small functional fixtures do not certify general research quality. Device memory is sampled whole-device usage; mixed hardware/model runs must be compared separately.',runs:rows},null,2)+'\n')
console.log(`Saved ${rows.length} completed profiles to ${options['--output']}`)
