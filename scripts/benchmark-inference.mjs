#!/usr/bin/env node
// Compare fixed workloads across server configurations. No models are downloaded or servers restarted.
import fs from 'node:fs/promises'
import { performance } from 'node:perf_hooks'
import { createHash } from 'node:crypto'

const args = process.argv.slice(2)
if (args.includes('--help')) {
  console.log('node scripts/benchmark-inference.mjs --prompt-file FILE [--alternate-prompt-file FILE] [--prefix-file FILE] [--url http://127.0.0.1:7863] [--repeat 3] [--max-tokens 256] [--temperature 1] [--output results.json]')
  console.log('Agent replay: --prompt-file TASK --observations-file JSON [--system-file SYSTEM]. JSON must contain 2..20 different observation strings. Sends one request per observation, with the same task and a different suffix. Use non-sensitive fixtures.')
  console.log('Use a second full prompt with the same long prefix and a changed ending to measure reuse after an edit and on return.')
  console.log('Optional prefix file is sent as a separate user message before both prompts. Use only with templates that support consecutive user messages.')
  console.log('Run separately for each GPU/quant/context/MTP configuration. Includes initial, repeated-prefix and continuation requests; initial is not guaranteed cold. Requires Node 20+.')
  process.exit(0)
}
const allowed = new Set(['--prompt-file', '--system-file', '--observations-file', '--alternate-prompt-file', '--prefix-file', '--url', '--repeat', '--max-tokens', '--temperature', '--output'])
const opts = {}
for (let i = 0; i < args.length; i += 2) {
  if (!allowed.has(args[i]) || !args[i + 1] || args[i + 1].startsWith('--')) throw new Error(`Invalid option: ${args[i]}`)
  opts[args[i]] = args[i + 1]
}
if (!opts['--prompt-file']) throw new Error('--prompt-file is required; use a fixed, representative research prompt.')
const url = (opts['--url'] || 'http://127.0.0.1:7863').replace(/\/$/, '')
const repeat = Number(opts['--repeat'] || 3)
const maxTokens = Number(opts['--max-tokens'] || 256)
const temperature = Number(opts['--temperature'] ?? 1)
if (!Number.isFinite(temperature) || temperature < 0 || temperature > 2) throw new Error('--temperature must be 0..2')
if (!Number.isInteger(repeat) || repeat < 1 || repeat > 20) throw new Error('--repeat must be 1..20')
if (!Number.isInteger(maxTokens) || maxTokens < 1 || maxTokens > 32768) throw new Error('--max-tokens must be 1..32768')
const prompt = await fs.readFile(opts['--prompt-file'], 'utf8')
const alternate = opts['--alternate-prompt-file'] ? await fs.readFile(opts['--alternate-prompt-file'], 'utf8') : null
if (alternate !== null && (!alternate.trim() || alternate === prompt)) throw new Error('Supply a different, nonempty alternate prompt.')
const observations = opts['--observations-file'] ? JSON.parse(await fs.readFile(opts['--observations-file'], 'utf8')) : undefined
if (observations !== undefined) {
  if (!Array.isArray(observations) || observations.length < 2 || observations.length > 20 ||
      observations.some(v=>typeof v!=='string' || !v.trim()) || new Set(observations).size !== observations.length)
    throw new Error('Provide 2..20 distinct nonempty observation strings in a JSON array.')
  if (alternate !== null || opts['--prefix-file'] || opts['--repeat'])
    throw new Error('Agent replay uses the observation count instead of --repeat, --alternate-prompt-file or --prefix-file.')
}
const systemText = opts['--system-file'] ? await fs.readFile(opts['--system-file'],'utf8') : 'Use only the supplied material. Cite supplied source IDs. State uncertainty clearly.'
const propsResponse = await fetch(`${url}/props`, { signal: AbortSignal.timeout(10000) })
if (!propsResponse.ok) throw new Error(`Server /props: HTTP ${propsResponse.status}`)
const props = await propsResponse.json()
const system = { role: 'system', content: systemText }
const prefix = opts['--prefix-file'] ? await fs.readFile(opts['--prefix-file'], 'utf8') : null
if (prefix !== null && !prefix.trim()) throw new Error('Empty prefix file.')
const messagesFor = content => [system, ...(prefix === null ? [] : [{role:'user', content:prefix}]), {role:'user', content}]
const base = messagesFor(prompt)

async function run(messages, label) {
  const start = performance.now()
  let firstTokenMs = null, usage = null, timings = null, finishReason = null, content = '', reasoning = ''
  const response = await fetch(`${url}/v1/chat/completions`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ model: 'local', messages, stream: true, stream_options: { include_usage: true },
      cache_prompt: true, temperature, top_p: temperature === 0 ? 1 : 0.95, top_k: temperature === 0 ? 1 : 20, min_p: 0, repeat_penalty: 1,
      presence_penalty: 0, seed: 42, max_tokens: maxTokens }),
    signal: AbortSignal.timeout(10 * 60 * 1000),
  })
  if (!response.ok) throw new Error(`HTTP ${response.status}: ${(await response.text()).slice(0, 1000)}`)
  let buffer = ''
  const decoder = new TextDecoder()
  function consume(line) {
    if (!line.startsWith('data:')) return
    const data = line.slice(5).trim()
    if (!data || data === '[DONE]') return
    const chunk = JSON.parse(data)
    usage = chunk.usage || usage
    timings = chunk.timings || timings
    const choice = chunk.choices?.[0], delta = choice?.delta
    finishReason = choice?.finish_reason || finishReason
    if (delta?.content || delta?.reasoning_content || delta?.tool_calls?.length) {
      firstTokenMs ??= performance.now() - start
    }
    content += delta?.content || ''
    reasoning += delta?.reasoning_content || ''
  }
  for await (const bytes of response.body) {
    buffer += decoder.decode(bytes, { stream: true })
    const lines = buffer.split('\n')
    buffer = lines.pop() || ''
    for (const line of lines) consume(line.trim())
  }
  buffer += decoder.decode()
  if (buffer.trim()) consume(buffer.trim())
  const elapsedMs = performance.now() - start
  const cachedTokens = timings?.cache_n ?? usage?.prompt_tokens_details?.cached_tokens ?? null
  const evaluatedTokens = timings?.prompt_n ?? (cachedTokens !== null && usage?.prompt_tokens >= cachedTokens ? usage.prompt_tokens - cachedTokens : null)
  const cacheFraction = cachedTokens !== null && evaluatedTokens !== null && cachedTokens + evaluatedTokens > 0
    ? cachedTokens / (cachedTokens + evaluatedTokens) : null
  const metrics = { label, firstTokenMs, elapsedMs, usage, timings, cachedTokens, evaluatedTokens, cacheFraction }
  console.log(JSON.stringify(metrics))
  return { ...metrics, finishReason, content, reasoning,
    outputSha256: createHash('sha256').update(JSON.stringify({ content, reasoning })).digest('hex'),
    endToEndTokensPerSecond: usage?.completion_tokens ? usage.completion_tokens * 1000 / elapsedMs : null,
    serverDecodeTokensPerSecond: timings?.predicted_per_second ?? null }
}
const results = []
let replaySummary
if (observations) {
  for (const [i, observation] of observations.entries()) {
    results.push(await run([...base,
      {role:'assistant',content:'Observation '+i+' '+observation},
      {role:'user',content:'This is a test. Reply with OK only.'}
    ], i===0 ? 'initial-cache-state-unknown' : 'changed-observation'))
  }
  // Aggregate by tokens rather than averaging hit percentages across requests.
  const warm=results.slice(1)
  const sum=values=>values.every(Number.isFinite) ? values.reduce((a,b)=>a+b,0) : null
  const cached=sum(warm.map(r=>r.cachedTokens))
  const evaluated=sum(warm.map(r=>r.evaluatedTokens))
  replaySummary={
    changedRequests:warm.length,
    cachedTokens:cached, evaluatedTokens:evaluated,
    cacheFraction:cached!==null && evaluated!==null && cached+evaluated>0 ? cached/(cached+evaluated) : null,
    promptMs:sum(warm.map(r=>r.timings?.prompt_ms)),
    firstTokenMs:sum(warm.map(r=>r.firstTokenMs)),
    workloadSha256:createHash('sha256').update(JSON.stringify([systemText,prompt,observations])).digest('hex'),
  }
  console.log(JSON.stringify({replaySummary}))
} else {
  for (let i = 0; i < repeat; i++) {
    const result = await run(base, i === 0 ? 'initial-cache-state-unknown' : 'repeated-prefix')
    results.push(result)
  }
  if (alternate !== null) {
    results.push(await run(messagesFor(alternate), 'edited-suffix'))
    results.push(await run(base, 'original-after-edit'))
  }
  const prior = results.at(-1)
  if (prior.content && prior.finishReason === 'stop') {
    results.push(await run([...base, { role: 'assistant', content: prior.content },
      { role: 'user', content: 'Identify the weakest supported conclusion and explain what additional evidence is needed.' }], 'continuation'))
  }
}
const output = opts['--output'] || 'inference-benchmark.json'
await fs.writeFile(output, JSON.stringify({ at: new Date().toISOString(), url,
  note: 'Initial cache state unknown. Repeated-prefix is an optimistic cache scenario. Timings are null if not supplied by the backend. A fixed seed does not guarantee bitwise determinism. Truncated output is not a quality evaluation.',
  maxTokens, temperature, replaySummary, separatePrefix: prefix !== null, props, results }, null, 2))
console.log(`Saved ${output}`)
