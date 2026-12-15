import { it, expect } from 'vitest'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { pathToFileURL } from 'node:url'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'

it('benchmarks streamed usage, repeated prefixes and continuation without a GPU or sockets', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'benchmark test #-'))
  try {
    const prompt = path.join(dir, 'prompt.txt'), output = path.join(dir, 'results.json')
    const loader = path.join(dir, 'mock-fetch.mjs'), log = path.join(dir, 'requests.jsonl')
    await fs.writeFile(prompt, 'Summarize source S1.')
    await fs.writeFile(loader, `
      import fs from 'node:fs/promises';
      globalThis.fetch = async (url, opts) => {
        if (url.endsWith('/props')) return Response.json({default_generation_settings:{n_ctx:32768}});
        await fs.appendFile(process.env.BENCH_TEST_REQUEST_LOG, opts.body + '\\n');
        const events = [
          {choices:[{delta:{reasoning_content:'Checking'}}]},
          {choices:[{delta:{content:'Evidence [S1].'},finish_reason:'stop'}]},
          {choices:[],usage:{prompt_tokens:100,completion_tokens:10},timings:{predicted_per_second:25,
            ...(opts.body.includes('Observation 2') ? {cache_n:20,prompt_n:30,prompt_ms:200} :
              opts.body.includes('Observation 1') ? {cache_n:80,prompt_n:20,prompt_ms:100} :
              opts.body.includes('source S2') ? {cache_n:80,prompt_n:20} : {})}},
        ];
        const text = events.map(e => 'data: ' + JSON.stringify(e) + '\\n\\n').join('') + 'data: [DONE]\\n\\n';
        const bytes = new TextEncoder().encode(text);
        return new Response(new ReadableStream({ start(c) {
          c.enqueue(bytes.slice(0, 17)); c.enqueue(bytes.slice(17)); c.close();
        }}), {headers:{'content-type':'text/event-stream'}});
      };
    `)
    await promisify(execFile)(process.execPath, ['--import', pathToFileURL(loader).href, 'scripts/benchmark-inference.mjs',
      '--prompt-file', prompt, '--repeat', '2', '--output', output],
      { env: { ...process.env, BENCH_TEST_REQUEST_LOG: log }, timeout: 10000 })
    const result = JSON.parse(await fs.readFile(output, 'utf8'))
    const requests = (await fs.readFile(log, 'utf8')).trim().split('\n').map((line) => JSON.parse(line))
    expect(result.results.map((r: any) => r.label)).toEqual(['initial-cache-state-unknown', 'repeated-prefix', 'continuation'])
    expect(result.results[0].firstTokenMs).toBeGreaterThanOrEqual(0)
    expect(result.results[0].usage.completion_tokens).toBe(10)
    expect(result.results[0].serverDecodeTokensPerSecond).toBe(25)
    expect(result.results[0].cacheFraction).toBeNull()
    expect(requests[0].messages).toEqual(requests[1].messages)
    expect(requests[2].messages).toHaveLength(4)
    const alternate = path.join(dir,'edit.txt')
    const prefix = path.join(dir,'prefix.txt')
    await fs.writeFile(prefix, 'Source archive.')
    await fs.writeFile(alternate, 'Summarize source S2.')
    await promisify(execFile)(process.execPath, ['--import', pathToFileURL(loader).href, 'scripts/benchmark-inference.mjs',
      '--prompt-file', prompt, '--alternate-prompt-file', alternate, '--prefix-file', prefix, '--temperature', '0', '--repeat', '1', '--output', output],
      { env: { ...process.env, BENCH_TEST_REQUEST_LOG: log }, timeout: 10000 })
    const greedy = JSON.parse(await fs.readFile(output, 'utf8'))
    const allRequests = (await fs.readFile(log, 'utf8')).trim().split('\n').map((line) => JSON.parse(line))
    expect(greedy.temperature).toBe(0)
    expect(greedy.results[1]).toMatchObject({label:'edited-suffix',cachedTokens:80,evaluatedTokens:20,cacheFraction:0.8})
    expect(greedy.results[2].label).toBe('original-after-edit')
    expect(allRequests[4].messages.slice(1)).toEqual([{role:'user', content:'Source archive.'},{role:'user', content:'Summarize source S2.'}])
    expect(allRequests[5].messages).toEqual(allRequests[3].messages)
    expect(allRequests[3].temperature).toBe(0)
    expect(allRequests[3].top_k).toBe(1)
    expect(greedy.results[0].outputSha256).toBe(result.results[0].outputSha256)
    const observations=path.join(dir,'observations.json')
    await fs.writeFile(observations,JSON.stringify(['a','b','c']))
    const replay=()=>promisify(execFile)(process.execPath, ['--import',pathToFileURL(loader).href,'scripts/benchmark-inference.mjs',
      '--prompt-file',prompt,'--system-file',prefix,'--observations-file',observations,'--output',output],
      {env:{...process.env,BENCH_TEST_REQUEST_LOG:log},timeout:10000})
    await replay()
    const {replaySummary,results}=JSON.parse(await fs.readFile(output,'utf8'))
    expect(results).toHaveLength(3)
    expect(replaySummary).toMatchObject({changedRequests:2,cachedTokens:100,evaluatedTokens:50,cacheFraction:2/3,promptMs:300})
    const turns=(await fs.readFile(log,'utf8')).trim().split('\n').slice(-3).map(line=>JSON.parse(line).messages)
    expect(turns[0].slice(0,2)).toEqual(turns[2].slice(0,2))
    expect(turns[2][2].content).toBe('Observation 2 c')
    await fs.writeFile(observations,JSON.stringify(['a','a']))
    await expect(replay()).rejects.toThrow('distinct nonempty')
  } finally { await fs.rm(dir, { recursive: true, force: true }) }
}, 20000)
