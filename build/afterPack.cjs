const fs = require('fs')
const path = require('path')

/**
 * AppImage mounts the application via FUSE. Chromium's setuid sandbox helper
 * (`chrome-sandbox`) cannot have the required root:4755 ownership/mode inside
 * that mount, and Electron aborts before the app's JS entrypoint can append
 * command-line switches. Wrap the packaged Linux executable so AppImage runs
 * with --no-sandbox from process start, while deb/tar/dev keep the normal path.
 */
module.exports = async function afterPack(context) {
  const resources = context.packager.getResourcesDir(context.appOutDir)
  if (context.electronPlatformName === 'darwin') {
    repairMacPtyHelpers(path.join(resources, 'app.asar.unpacked', 'node_modules', 'node-pty'))
  }
  const worker = path.join(resources, 'app.asar.unpacked', 'dist-electron', 'agent-worker.js')
  const workerStat = fs.statSync(worker, { throwIfNoEntry: false })
  if (!workerStat?.isFile() || workerStat.size === 0) {
    throw new Error(`Packaged agent worker is missing or empty: ${worker}`)
  }
  if (context.electronPlatformName !== 'linux') return

  const appOutDir = context.appOutDir
  const exeName = context.packager?.executableName || 'one-click-research-agent'
  const exePath = path.join(appOutDir, exeName)
  const binPath = `${exePath}.bin`

  if (!fs.existsSync(exePath)) return

  const current = fs.readFileSync(exePath)
  if (current.slice(0, 2).toString() === '#!') return

  if (fs.existsSync(binPath)) fs.rmSync(binPath, { force: true })
  fs.renameSync(exePath, binPath)

  const script = `#!/bin/sh
set -e
APP_DIR="$(dirname "$(readlink -f "$0")")"
REAL_EXE="$APP_DIR/${exeName}.bin"

if [ -n "$APPIMAGE" ] || [ -n "$APPDIR" ]; then
  exec "$REAL_EXE" --no-sandbox "$@"
fi

exec "$REAL_EXE" "$@"
`

  fs.writeFileSync(exePath, script, { mode: 0o755 })
  fs.chmodSync(binPath, 0o755)
}

// node-pty 1.1.0 publishes Darwin prebuilt spawn-helper without execute bits.
// Do this on staged files, before signing, so installed apps need no chmod.
function repairMacPtyHelpers(ptyRoot) {
  const dirs = [path.join(ptyRoot, 'build', 'Release'), path.join(ptyRoot, 'build', 'Debug')]
  const prebuilds = path.join(ptyRoot, 'prebuilds')
  if (fs.existsSync(prebuilds)) {
    for (const entry of fs.readdirSync(prebuilds, { withFileTypes: true })) {
      if (entry.isDirectory() && entry.name.startsWith('darwin-')) dirs.push(path.join(prebuilds, entry.name))
    }
  }
  let count = 0
  for (const dir of dirs) {
    const helper = path.join(dir, 'spawn-helper')
    if (!fs.existsSync(helper)) continue
    fs.chmodSync(helper, 0o755)
    fs.accessSync(helper, fs.constants.X_OK)
    count++
  }
  if (!count) throw new Error(`Missing macOS node-pty spawn-helper under ${ptyRoot}`)
}

module.exports.repairMacPtyHelpers = repairMacPtyHelpers
