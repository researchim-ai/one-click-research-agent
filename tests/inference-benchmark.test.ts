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
          {choices:[],usage:{prompt_tokens:100,completion_tokens:10},timings:{predicted_per_second:25}},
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
    expect(requests[0].messages).toEqual(requests[1].messages)
    expect(requests[2].messages).toHaveLength(4)
    await promisify(execFile)(process.execPath, ['--import', pathToFileURL(loader).href, 'scripts/benchmark-inference.mjs',
      '--prompt-file', prompt, '--temperature', '0', '--repeat', '1', '--output', output],
      { env: { ...process.env, BENCH_TEST_REQUEST_LOG: log }, timeout: 10000 })
    const greedy = JSON.parse(await fs.readFile(output, 'utf8'))
    const allRequests = (await fs.readFile(log, 'utf8')).trim().split('\n').map((line) => JSON.parse(line))
    expect(greedy.temperature).toBe(0)
    expect(allRequests[3].temperature).toBe(0)
    expect(allRequests[3].top_k).toBe(1)
    expect(greedy.results[0].outputSha256).toBe(result.results[0].outputSha256)
  } finally { await fs.rm(dir, { recursive: true, force: true }) }
})
