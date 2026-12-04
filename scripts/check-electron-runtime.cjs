// Run after `npm run build`; --native additionally checks a terminal rebuilt
// for the host's Electron architecture (before cross-compiling another arch).
const assert = require('node:assert/strict')
const path = require('node:path')
const { execFileSync } = require('node:child_process')
const { Worker } = require('node:worker_threads')
const { packagedExecutable, packagedPtyRequest } = require('./runtime-layout.cjs')
const resourcesIndex = process.argv.indexOf('--resources')
assert.ok(resourcesIndex < 0 || process.argv[resourcesIndex + 1], '--resources requires a directory')
const resources = resourcesIndex < 0 ? null : path.resolve(process.argv[resourcesIndex + 1])

if (!process.versions.electron) {
  const executable = resources
    ? packagedExecutable(resources, process.platform, require('../package.json').name)
    : require('electron')
  execFileSync(executable, [__filename, ...process.argv.slice(2)], {
    env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' }, stdio: 'inherit', timeout: 30000,
  })
} else {
  const project = path.resolve(__dirname, '..')
  const expected = require(path.join(project, 'node_modules/electron/package.json')).version
  assert.equal(process.versions.electron, expected)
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
    // macOS's spawn-helper and Windows's ConPTY worker have different ASAR
    // requirements; use the same platform-specific layout as the application.
    const pty = require(resources ? packagedPtyRequest(resources) : 'node-pty')
    await require('./terminal-smoke.cjs').checkTerminalHandshake(pty, {
      platform: process.platform, cwd: project,
      env: Object.fromEntries(Object.entries(process.env).filter(([, value]) => typeof value === 'string')),
      terminateOwnedProcess(pid) {
        assert.ok(Number.isSafeInteger(pid) && pid > 0, 'Invalid owned terminal PID')
        if (process.platform === 'win32') {
          execFileSync('taskkill', ['/PID', String(pid), '/T', '/F'], { stdio: 'ignore', timeout: 3000 })
        } else process.kill(pid, 'SIGKILL')
      },
    })
  }

  ;(async () => {
    await checkWorker()
    const native = process.argv.includes('--native')
    if (native) await checkTerminal()
    const result = JSON.stringify({ electron: process.versions.electron, node: process.versions.node,
      platform: process.platform, arch: process.arch, packagedResources: !!resources,
      productionWorker: 'ok', terminal: native ? 'ok' : 'not-requested' })
    // This is an isolated checker process. Flush diagnostics and exit after the
    // verified shell has exited; ConPTY helper handles must not hang the CI job.
    process.stdout.write(result + '\n', () => process.exit(0))
  })().catch(error => { process.stderr.write((error.stack || String(error)) + '\n', () => process.exit(1)) })
}
