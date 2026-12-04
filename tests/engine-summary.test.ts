import { it, expect } from 'vitest'
import fs from 'node:fs/promises'
import path from 'node:path'
import os from 'node:os'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'

it('summarizes measured timings, warm cache, memory and failures without treating running profiles as results', async () => {
  const dir=await fs.mkdtemp(path.join(os.tmpdir(),'engine-summary-'))
  try {
    const root=path.join(dir,'reports'), run=path.join(root,'candidate'), logs=path.join(run,'baseline'), out=path.join(dir,'summary.json')
    await fs.mkdir(logs,{recursive:true})
    await fs.writeFile(path.join(logs,'gpu-telemetry.jsonl'),[900,700].map(freeMiB=>JSON.stringify({gpus:[{index:1,temperature:74,usedMiB:24000-freeMiB,freeMiB}]})).join('\n'))
    await fs.writeFile(path.join(logs,'server.log'),'FA_QUANTS = q4_0-q4_0,q8_0-q8_0 |\noffloaded 66/66 layers to GPU\nno FlashAttention vector kernel compiled, converting K and V to f16 instead (slow)\n')
    const response={timings:{predicted_per_second:50},elapsedMs:5000,usage:{prompt_tokens:1000}}
    await fs.writeFile(path.join(run,'results.json'),JSON.stringify({model:'/models/target.gguf',hardware:'fixture',ctx:262144,profiles:[
      {name:'baseline',status:'passed',cases:[{name:'decode-1',status:'passed',response},{name:'retrieval-1000',status:'passed',response,warm:{response:{...response,elapsedMs:100},cachedTokens:950,parsed:{sum:222709},passed:true}}]},
      {name:'failed',status:'failed',cases:[],safetyFailure:{kind:'out_of_memory'}},
      {name:'pending',status:'running',cases:[]},
    ]}))
    await promisify(execFile)(process.execPath,['scripts/summarize-engine-evals.mjs','--root',root,'--output',out])
    const result=JSON.parse(await fs.readFile(out,'utf8'))
    expect(result.runs).toHaveLength(2)
    const row=result.runs[0]
    expect(row.decodeMedian).toBe(50)
    expect(row.decodeWorkloadsWallMs).toBe(5000)
    expect(row.observedMinFreeMiB['1']).toBe(700)
    expect(row.observedDeviceMemoryMiB['1']).toBe(23300)
    expect(row.cases[1].warm).toMatchObject({wallMs:100,cachedTokens:950,passed:true})
    expect(row.backendRuntime.flashAttentionKernels).toEqual(['q4_0-q4_0','q8_0-q8_0'])
    expect(row.backendRuntime.offloadedLayers).toEqual([{offloaded:66,total:66}])
    expect(row.backendRuntime.fallbackWarnings).toHaveLength(1)
    expect(result.runs[1].safetyFailure.kind).toBe('out_of_memory')
  } finally {await fs.rm(dir,{recursive:true,force:true})}
})
