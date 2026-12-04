// Run after `npm run build`; --native additionally checks a terminal rebuilt
// for the host's Electron architecture (before cross-compiling another arch).
const assert = require('node:assert/strict')
const path = require('node:path')
const { execFileSync } = require('node:child_process')
const { Worker } = require('node:worker_threads')

if (!process.versions.electron) {
  execFileSync(require('electron'), [__filename, ...process.argv.slice(2)], {
    env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' }, stdio: 'inherit', timeout: 30000,
  })
} else {
  const project = path.resolve(__dirname, '..')
  const expected = require(path.join(project, 'node_modules/electron/package.json')).version
  assert.equal(process.versions.electron, expected)
  const resourcesIndex = process.argv.indexOf('--resources')
  assert.ok(resourcesIndex < 0 || process.argv[resourcesIndex + 1], '--resources requires a directory')
  const resources = resourcesIndex < 0 ? null : path.resolve(process.argv[resourcesIndex + 1])
  const workerFile = resources
    ? path.join(resources, 'app.asar.unpacked/dist-electron/agent-worker.js')
    : path.join(project, 'dist-electron/agent-worker.js')
  if (resources) {
    const packaged = JSON.parse(require('@electron/asar').extractFile(path.join(resources, 'app.asar'), 'package.json'))
    assert.equal(packaged.version, require(path.join(project, 'package.json')).version)
  }

  async function checkWorker() {
    const worker = new Worker(`
      require(${JSON.stringify(workerFile)});
      require('node:worker_threads').parentPort.postMessage({ ready: true });
    `, { eval: true })
    try {
      await new Promise((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error('Production worker startup timed out')), 10000)
        const settle = (error) => { clearTimeout(timer); error ? reject(error) : resolve() }
        worker.once('message', message => {
          if (message.ready) settle(); else settle(new Error('Unexpected worker startup message'))
        })
        worker.once('error', settle)
        worker.once('exit', code => settle(new Error(`Worker exited before ready: ${code}`)))
      })
    } finally { await worker.terminate() }
  }

  async function checkTerminal() {
    const pty = require(resources ? path.join(resources, 'app.asar.unpacked/node_modules/node-pty') : 'node-pty')
    const terminal = pty.spawn(process.execPath, ['-e', "console.log('OCA_ELECTRON_PTY_OK')"], {
      cwd: project, cols: 80, rows: 24,
      env: Object.fromEntries(Object.entries(process.env).filter(([, value]) => typeof value === 'string')),
    })
    try {
      await new Promise((resolve, reject) => {
        let output = '', exitCode
        const timer = setTimeout(() => reject(new Error('Electron terminal startup timed out')), 10000)
        const finish = (error) => { clearTimeout(timer); error ? reject(error) : resolve() }
        const check = () => {
          if (exitCode !== undefined && exitCode !== 0) finish(new Error(`Terminal exited ${exitCode}: ${output}`))
          else if (exitCode === 0 && output.includes('OCA_ELECTRON_PTY_OK')) finish()
        }
        terminal.onData(data => { output += data; check() })
        terminal.onExit(event => { exitCode = event.exitCode; check() })
      })
    } finally { try { terminal.kill() } catch {} }
  }

  ;(async () => {
    await checkWorker()
    const native = process.argv.includes('--native')
    if (native) await checkTerminal()
    console.log(JSON.stringify({ electron: process.versions.electron, node: process.versions.node,
      platform: process.platform, arch: process.arch, packagedResources: !!resources,
      productionWorker: 'ok', terminal: native ? 'ok' : 'not-requested' }))
  })().catch(error => { console.error(error); process.exitCode = 1 })
}
