// Fixed synthetic workload for an already running local llama-server.
// Never opens a project or executes returned tool calls.
import { readFileSync } from 'node:fs'
import { isDeepStrictEqual } from 'node:util'
import { freemem, totalmem } from 'node:os'
import { performance } from 'node:perf_hooks'

const stableTools = process.argv.includes('--stable-tools')
const compact = process.argv.includes('--compact')
const port = Number(process.argv.slice(2).find(arg => arg !== '--stable-tools' && arg !== '--compact') ?? 7863)
const tools = [{type:'function',function:{name:'read_file',description:'Read one file',parameters:{type:'object',properties:{path:{type:'string'}},required:['path']}}}]
if (!Number.isInteger(port) || port < 1 || port > 65535) throw Error('Usage: node scripts/check-laptop-inference.mjs [port] [--stable-tools] [--compact]')
const messages = compact
  ? [{role:'system', content:readFileSync(new URL('../prompts/system.compact.md', import.meta.url), 'utf8').trim()}]
  : []
const results = []
async function ask(content, stage) {
  messages.push({ role: 'user', content })
  const before = Math.round(freemem()/1048576)
  const start = performance.now()
  const response = await fetch('http://127.0.0.1:'+port+'/v1/chat/completions', {
    method:'POST', headers:{ 'Content-Type':'application/json' },
    body: JSON.stringify({ model:'local', messages, ...(compact ? {chat_template_kwargs:{enable_thinking:false}} : {}),
      tools:stableTools || stage==='tool' ? tools : undefined, temperature:0, max_tokens:384, cache_prompt:true }),
    signal: AbortSignal.timeout(240000), redirect:'error',
  })
  if (!response.ok) throw Error('llama-server HTTP '+response.status)
  const {choices,timings} = await response.json()
  const message = choices[0].message
  results.push({stage, availableRamMiB:before, elapsedMs:Math.round(performance.now()-start),
    timings, finish:choices[0].finish_reason, passed:false})
  messages.push(message)
  return message
}

const rows = Array.from({length:230},(_,i)=>'S'+i+',M'+i%7+','+(i===47?99:i===196?98:i%75)+'\n')
const answer = await ask('Read this experiment register. Each line contains ID, method and validation score.\n'+rows.join('')+
  'Return only a JSON object with fields best_id, best_score, second_id, second_score, difference, best_method, second_method and winner_count. The IDs and methods are strings, the other values are integers. No markdown.', 'ranking')
const expected = {best_id:'S47',best_score:99,second_id:'S196',second_score:98,difference:1,best_method:'M5',second_method:'M0',winner_count:1}
function parse(text) {
  try { return JSON.parse(text) } catch { return undefined }
}
results[0].passed = isDeepStrictEqual(parse(answer.content),expected) && results[0].finish !== 'length'
// Default stresses a tool change. --stable-tools measures reuse within a phase.
const request = await ask('Read the winner details using the read_file tool. The filename is results/<winner ID>.txt. Call the tool now.',
  'tool')
const call = request.tool_calls?.[0]?.function
results[1].passed = request.tool_calls?.length===1 && call?.name==='read_file' &&
  isDeepStrictEqual(parse(call.arguments),{path:'results/S47.txt'}) && results[1].finish !== 'length'
if (!results[0].passed) results[0].response = answer
if (!results[1].passed) results[1].response = request
console.log(JSON.stringify({ stableTools, compact, platform:process.platform, totalRamMiB:Math.round(totalmem()/1048576), results },null,2))
if (results.some(r=>!r.passed)) process.exitCode = 1
