const assert = require('node:assert/strict')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const http = require('node:http')
const { randomUUID } = require('node:crypto')
const { Worker } = require('node:worker_threads')

/** Real production worker, real loopback sockets and real file tools. Only the
 * model responses are fixtures; no global fetch mocks, model download or GPU. */
async function checkWorkerInference(workerFile, { timeoutMs = 10000 } = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'oca-worker-http-'))
  const workspace = path.join(root, 'Рабочая папка')
  fs.mkdirSync(workspace)
  const nonce = 'HTTP_WORKER_' + randomUUID()
  fs.writeFileSync(path.join(workspace, 'input.json'), JSON.stringify({ nonce }))
  let requests = 0, worker, failure
  const tools = []
  const server = http.createServer((req, res) => {
    req.setEncoding('utf8')
    let raw = ''
    req.on('data', chunk => { raw += chunk })
    req.on('end', () => {
      try {
        const body = JSON.parse(raw)
        if (req.url === '/tokenize') {
          res.setHeader('content-type', 'application/json')
          res.end(JSON.stringify({ tokens: Array(Math.ceil(body.content.length / 4)).fill(1) }))
          return
        }
        assert.equal(req.url, '/v1/chat/completions')
        assert.equal(body.stream, true)
        requests++
        const call = (name, args) => ({ tool_calls: [{ index: 0, id: 'http-' + requests, type: 'function', function: { name, arguments: JSON.stringify(args) } }] })
        let delta
        if (requests === 1) delta = call('read_file', { path: 'input.json' })
        else if (requests === 2) {
          assert.ok(body.messages.some(m => m.role === 'tool' && m.content?.includes(nonce)), 'Read result did not reach inference')
          delta = call('write_file', { path: 'result.txt', content: nonce })
        } else {
          assert.equal(requests, 3, 'Unexpected extra model request')
          assert.equal(fs.readFileSync(path.join(workspace, 'result.txt'), 'utf8'), nonce)
          delta = { content: 'Verified result ' + nonce }
        }
        const data = Buffer.from('data: ' + JSON.stringify({ choices: [{ delta, finish_reason: delta.tool_calls ? 'tool_calls' : 'stop' }] }) + '\n\ndata: [DONE]\n\n')
        res.writeHead(200, { 'content-type': 'text/event-stream' })
        // Exercise chunked SSE framing rather than a buffered JSON response.
        res.write(data.subarray(0, 17)); res.end(data.subarray(17))
      } catch (error) { failure = error; res.writeHead(500); res.end(String(error)) }
    })
  })
  try {
    await new Promise((resolve, reject) => { server.once('error', reject); server.listen(0, '127.0.0.1', resolve) })
    worker = new Worker(workerFile, { env: { ...process.env, OCA_DATA_DIR: path.join(root, 'data') } })
    const result = await new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('Production worker HTTP inference timed out: ' + JSON.stringify({ requests, tools }))), timeoutMs)
      const finish = (error, value) => { clearTimeout(timer); error ? reject(error) : resolve(value) }
      worker.on('error', error => finish(error))
      worker.on('exit', code => finish(new Error('Production worker exited before result: ' + code)))
      worker.on('message', msg => {
        if (msg.type === 'query-ctx') worker.postMessage({ type: 'query-ctx-result', id: msg.id, ctxSize: 65536 })
        else if (msg.type === 'approval') finish(new Error('Unexpected approval in isolated file-tool fixture'))
        else if (msg.type === 'emit' && msg.event?.type === 'tool_call') tools.push(msg.event.name)
        else if (msg.type === 'done') finish(msg.error ? new Error(msg.result) : null, msg)
      })
      worker.postMessage({ type: 'run', payload: {
        message: 'Read input.json, copy its exact nonce into result.txt using write_file, then report the result. Do not execute commands or use the network.',
        workspace, apiUrl: `http://127.0.0.1:${server.address().port}`, ctxSize: 65536,
        session: { id: randomUUID(), title: 'HTTP check', messages: [], uiMessages: [], projectContextAdded: false, createdAt: 0, updatedAt: 0 },
        config: { customTools: [], selectedPreset: 'default', systemPrompt: 'Use the file tools to complete the user task.', appLanguage: 'en',
          generationMode: 'instruct', maxIterations: 4, webSearchProvider: 'disabled', approvalForFileOps: false, approvalForCommands: false,
          phaseToolLoadouts: true, lastQuant: '27-UD-IQ2_XXS', reasoningEffort: 'default' },
      } })
    })
    if (failure) throw failure
    assert.equal(requests, 3)
    assert.ok(result.result.includes(nonce))
    assert.equal(result.session.task.status, 'completed')
    assert.deepEqual(tools, ['read_file', 'write_file'])
    assert.equal(fs.readFileSync(path.join(workspace, 'result.txt'), 'utf8'), nonce)
    return { requests, tools, result: 'ok' }
  } finally {
    if (worker) await worker.terminate()
    server.closeAllConnections()
    await new Promise(resolve => server.close(resolve))
    fs.rmSync(root, { recursive: true, force: true })
  }
}
module.exports = { checkWorkerInference }
