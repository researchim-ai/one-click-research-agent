// Infrastructure smoke only: stock llama.cpp + 1.2MB upstream fixture on CPU.
// It verifies the desktop server manager and transport, not model/task quality.
const assert = require('node:assert/strict')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const net = require('node:net')
const { createHash } = require('node:crypto')
const { execFileSync, spawnSync } = require('node:child_process')
const argument = name => { const i = process.argv.indexOf(name); assert.ok(i < 0 || process.argv[i + 1], name + ' requires a value'); return i < 0 ? null : process.argv[i + 1] }
const root = path.resolve(argument('--root') || fs.mkdtempSync(path.join(os.tmpdir(), 'oca-llama-check-')))
const bundleArgument = argument('--runtime-bundle')
const resources = argument('--resources')
const bundle = bundleArgument || path.join(root, 'runtime.cjs')
const tag = 'b13026'
const modelHash = '270cba1bd5109f42d03350f60406024560464db173c0e387d91f0426d3bd256d'
const data = path.join(root, 'state')
const install = path.join(data, 'llama-bin')
const model = path.join(root, 'Модель с пробелами', 'stories260K.gguf')
fs.mkdirSync(root, { recursive: true })
process.env.OCA_DATA_DIR = data
if (!bundleArgument) {
  const entry = `export * as server from ${JSON.stringify(path.resolve(__dirname, '../electron/server-manager.ts'))};
    export * as config from ${JSON.stringify(path.resolve(__dirname, '../electron/config.ts'))};
    export {serviceFetch} from ${JSON.stringify(path.resolve(__dirname, '../electron/service-http.ts'))};
    export {activateInstall,findExtractedServer} from ${JSON.stringify(path.resolve(__dirname, '../electron/llama-install.ts'))};`
  require('esbuild').buildSync({ stdin: { contents: entry, resolveDir: __dirname, loader: 'ts' }, outfile: bundle, bundle: true, platform: 'node', format: 'cjs', packages: 'external',
    banner: { js: `var require = require('node:module').createRequire(${JSON.stringify(path.resolve(__dirname, '../package.json'))});` } })
}
const runtime = require(bundle)
async function download(url, file, hash) {
  if (fs.existsSync(file) && (!hash || createHash('sha256').update(fs.readFileSync(file)).digest('hex') === hash)) return
  const response = await fetch(url, { signal: AbortSignal.timeout(60000) })
  assert.ok(response.ok, 'Download HTTP ' + response.status + ': ' + url)
  const bytes = Buffer.from(await response.arrayBuffer())
  if (hash) assert.equal(createHash('sha256').update(bytes).digest('hex'), hash)
  fs.mkdirSync(path.dirname(file), { recursive: true }); fs.writeFileSync(file, bytes)
}
async function prepare() {
  assert.equal(process.arch, 'x64', 'This CPU smoke fixture targets Windows/Linux x64')
  const variant = process.platform === 'win32' ? 'win-cpu-x64' : 'ubuntu-x64'
  assert.ok(['win32', 'linux'].includes(process.platform))
  console.log('llama-check: downloading pinned CPU runtime and small GGUF fixture')
  const asset = process.platform === 'win32'
    ? { name: 'llama-b13026-bin-win-cpu-x64.zip', sha256: '58342c5f68339e88614cb54135bd086c9748c57430d8bbe9f629933d8cae71cc' }
    : { name: 'llama-b13026-bin-ubuntu-x64.tar.gz', sha256: '8e86a5705d932641dd0707314a157ac41b916c7b5455aae7f5cc56e67ac0cedb' }
  const archive = path.join(root, asset.name)
  await Promise.all([
    download(`https://github.com/ggml-org/llama.cpp/releases/download/${tag}/${asset.name}`, archive, asset.sha256),
    download('https://huggingface.co/ggml-org/models-moved/resolve/main/tinyllamas/stories260K.gguf', model, modelHash),
  ])
  fs.mkdirSync(install, { recursive: true })
  if (archive.endsWith('.zip')) {
    const zip = await require('jszip').loadAsync(fs.readFileSync(archive))
    for (const entry of Object.values(zip.files)) {
      const target = path.resolve(install, entry.name), relative = path.relative(install, target)
      assert.ok(relative !== '..' && !relative.startsWith('..' + path.sep) && !path.isAbsolute(relative), 'Unsafe archive path')
      if (entry.dir) fs.mkdirSync(target, { recursive: true })
      else { fs.mkdirSync(path.dirname(target), { recursive: true }); fs.writeFileSync(target, await entry.async('nodebuffer')) }
    }
  } else execFileSync('tar', ['xzf', archive, '-C', install], { timeout: 30000 })
  const executable = runtime.findExtractedServer(install, process.platform === 'win32' ? 'llama-server.exe' : 'llama-server')
  assert.ok(executable, 'Extracted server missing')
  runtime.activateInstall(install, { binary: path.relative(install, executable), tag, variant })
  fs.writeFileSync(path.join(install, '.variant'), variant)
  fs.writeFileSync(path.join(install, '.release-tag'), tag)
}
async function check() {
  const { server, config, serviceFetch } = runtime
  // Never connect a fixture to an existing application server or stop it.
  await new Promise((resolve, reject) => {
    const probe = net.createServer(); probe.once('error', reject)
    probe.listen(7863, '127.0.0.1', () => probe.close(resolve))
  })
  config.save({ generationMode: 'instruct', speculativeDecoding: 'off', reasoningEffort: 'default' })
  // This tiny fixture has 8-wide attention heads, below q8_0's 32-value block.
  const args = { nGpuLayers: 0, ctxSize: 512, threads: 2, cacheTypeK: 'f16', cacheTypeV: 'f16', tensorSplit: null, flashAttn: false }
  const watchdog = setTimeout(() => {
    console.error('llama-check: overall runtime deadline exceeded')
    void server.stop().finally(() => process.exit(1))
  }, 55000)
  const launch = async () => { server.start(model, undefined, args); await server.waitReady(20); await server.validateLoadedModel() }
  const request = signal => serviceFetch(server.llamaApiUrl() + '/v1/chat/completions', {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, signal,
    body: JSON.stringify({ messages: [{ role: 'user', content: 'Once upon a time. Привет!' }], stream: true, max_tokens: 32, temperature: 0, chat_template_kwargs: { enable_thinking: false } }),
  })
  try {
    console.log('llama-check: production startup and first non-streaming response')
    await launch(); assert.equal((await server.health()).status, 'ok')
    console.log('llama-check: streamed response')
    const response = await request(AbortSignal.timeout(10000))
    assert.equal(response.status, 200)
    const text = await response.text()
    assert.ok(text.includes('data: ') && text.includes('[DONE]'), 'Incomplete SSE response')
    console.log('llama-check: cancellation and subsequent request')
    const controller = new AbortController(), canceled = await request(controller.signal)
    const reader = canceled.body.getReader(); await reader.read(); controller.abort(); await reader.cancel().catch(() => {})
    const subsequent = await request(AbortSignal.timeout(10000))
    assert.equal(subsequent.status, 200); assert.ok((await subsequent.text()).includes('[DONE]'))
    console.log('llama-check: stop and restart')
    await server.stop(); assert.equal(server.isRunning(), false)
    await launch(); await server.stop(); assert.equal(server.isRunning(), false)
    const summary = { platform: process.platform, arch: process.arch, electron: process.versions.electron, backend: tag, modelSha256: modelHash,
      packagedElectron: !!resources, scope: 'Tiny CPU infrastructure fixture, not an evaluation of Qwen or GPU/WDDM performance', startup: 'ok', firstResponse: 'ok', streaming: 'ok', cancellation: 'ok', restart: 'ok', ownedServerStopped: true }
    fs.writeFileSync(path.join(root, 'llama-check.json'), JSON.stringify(summary, null, 2)); console.log(JSON.stringify(summary))
  } finally { clearTimeout(watchdog); await server.stop() }
}
;(async () => {
  if (!bundleArgument) {
    await prepare()
    const executable = resources ? require('./runtime-layout.cjs').packagedExecutable(path.resolve(resources), process.platform, require('../package.json').name) : require('electron')
    const result = spawnSync(executable, [__filename, '--root', root, '--runtime-bundle', bundle, ...(resources ? ['--resources', resources] : [])], {
      env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' }, stdio: 'inherit', timeout: 75000,
    })
    if (result.error) throw result.error
    process.exitCode = result.status ?? 1
  } else await check()
})().catch(error => { console.error(error.stack || String(error)); process.exitCode = 1 })
