const assert = require('node:assert/strict')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const { execFileSync } = require('node:child_process')
const { getPath7za } = require('app-builder-lib/out/toolsets/7zip')

async function main() {
  const release = path.resolve(process.argv[2] || 'release')
  const sevenZip = await getPath7za()
  const { name, version } = require('../package.json')
  const expected = fs.readFileSync(path.resolve(__dirname, '../dist-electron/agent-worker.js'))
  const worker = path.join('resources', 'app.asar.unpacked', 'dist-electron', 'agent-worker.js')
  const artifacts = { 'x64-setup': '64', 'x64-portable': '64', 'arm64-setup': 'arm64' }
  const targets = process.argv.length > 3 ? process.argv.slice(3) : Object.keys(artifacts)
  for (const suffix of targets) {
    assert.ok(Object.hasOwn(artifacts, suffix), `Unknown installer target: ${suffix}`)
    const arch = artifacts[suffix]
    const file = path.join(release, `${name}-${version}-${suffix}.exe`)
    const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'oca-installer-'))
    try {
      // Some 7-Zip builds open the nested app archive automatically, while
      // others expose NSIS's $PLUGINSDIR payload. Inspect before extracting.
      const listing = execFileSync(sevenZip, ['l', '-slt', file], {
        timeout: 60000, encoding: 'utf8', maxBuffer: 16 * 1024 * 1024,
      })
      const paths = listing.split(/\r?\n/).filter(line => line.startsWith('Path = '))
        .map(line => line.slice(7).replaceAll('\\', '/'))
      if (paths.includes(worker.replaceAll('\\', '/'))) {
        const packaged = execFileSync(sevenZip, ['x', '-so', file, worker], {
          timeout: 60000, maxBuffer: expected.length + 1024,
        })
        assert.ok(packaged.equals(expected), `Missing or stale worker in ${file}`)
        console.log(`Verified worker in ${path.basename(file)}`)
        continue
      }
      const payload = path.join('$PLUGINSDIR', `app-${arch}.7z`)
      execFileSync(sevenZip, ['x', `-o${temp}`, file, payload], { timeout: 60000 })
      const packaged = execFileSync(sevenZip, ['x', '-so', path.join(temp, payload), worker], {
        timeout: 60000, maxBuffer: expected.length + 1024,
      })
      assert.ok(packaged.equals(expected), `Missing or stale worker in ${file}`)
      console.log(`Verified worker in ${path.basename(file)}`)
    } finally { fs.rmSync(temp, { recursive: true, force: true }) }
  }
}
main().catch(error => {
  console.error(error.stack || error.message)
  if (error.stdout?.length) console.error(error.stdout.toString())
  if (error.stderr?.length) console.error(error.stderr.toString())
  process.exitCode = 1
})
