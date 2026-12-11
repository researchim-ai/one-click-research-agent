const assert = require('node:assert/strict')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const { execFileSync } = require('node:child_process')
const { performance } = require('node:perf_hooks')
const { checkWorkerInference } = require('./worker-http-smoke.cjs')

if (process.versions.electron) {
  const runtime = path.dirname(process.execPath)
  const worker = path.join(runtime, 'resources', 'app.asar.unpacked', 'dist-electron', 'agent-worker.js')
  checkWorkerInference(worker).then(result => {
    fs.writeFileSync(process.argv[2], JSON.stringify({ runtime, result }))
  }).catch(error => { console.error(error); process.exitCode = 1 })
} else {
  const { name, version } = require('../package.json')
  const launcher = path.resolve(process.argv[2] || 'release', `${name}-${version}-x64-portable.exe`)
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'oca-portable-'))
  let canary
  try {
    const run = name => {
      const output = path.join(temp, `${name}.json`)
      const started = performance.now()
      execFileSync(launcher, [__filename, output], {
        env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' }, timeout: 90000, stdio: 'inherit',
      })
      const report = JSON.parse(fs.readFileSync(output, 'utf8'))
      assert.equal(report.result.result, 'ok')
      console.log(`${name}: ${Math.round(performance.now() - started)} ms`)
      return report.runtime
    }
    const runtime = run('first launch')
    const cacheRoot = path.join(process.env.LOCALAPPDATA, 'OneClickResearchAgent', 'portable')
    assert.equal(path.dirname(runtime).toLowerCase(), cacheRoot.toLowerCase(), 'Launch did not use the portable cache')
    assert.ok(fs.existsSync(path.join(runtime, '.ready')))
    canary = path.join(runtime, `${path.basename(temp)}.probe`)
    fs.writeFileSync(canary, 'cache reused', { flag: 'wx' })
    assert.equal(run('second launch'), runtime)
    assert.equal(fs.readFileSync(canary, 'utf8'), 'cache reused', 'Launcher replaced the cached runtime')
  } finally {
    if (canary) fs.rmSync(canary, { force: true })
    fs.rmSync(temp, { recursive: true, force: true })
  }
}
