const fs = require('node:fs')
const path = require('node:path')

// node-pty publishes ABI-stable Node-API binaries under custom filenames that
// @electron/rebuild does not recognize. Use those on Windows, where rebuilding
// them adds an unnecessary Visual Studio dependency. Linux still builds from
// source; macOS keeps its existing rebuild/helper-permission path.
module.exports = async function beforeBuild({ appDir, platform, arch, electronVersion }) {
  const target = typeof platform === 'string' ? platform : platform?.nodeName
  if (target !== 'win32' || !['x64', 'arm64'].includes(arch)) return true
  const modules = path.join(appDir, 'node_modules')
  const pty = path.join(modules, 'node-pty')
  const pkg = JSON.parse(fs.readFileSync(path.join(pty, 'package.json'), 'utf8'))
  if (pkg.version !== '1.1.0') return true
  const binaries = path.join(pty, 'prebuilds', `win32-${arch}`)
  const names = ['conpty.node', 'conpty_console_list.node', 'pty.node']
  if (names.some(name => !fs.existsSync(path.join(binaries, name)))) return true
  // Never skip another dependency's native build if one is added in the future.
  const pending = [modules]
  while (pending.length) {
    const dir = pending.pop()
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const file = path.join(dir, entry.name)
      if (file === pty || entry.isSymbolicLink()) continue
      if (entry.isDirectory()) pending.push(file)
      else if (entry.name === 'binding.gyp') return true
    }
  }
  for (const name of names) validateNodeApiBinary(path.join(binaries, name), arch)
  for (const name of ['winpty.dll', 'winpty-agent.exe']) {
    if (!fs.statSync(path.join(binaries, name)).size) throw new Error(`Empty node-pty helper: ${name}`)
  }
  // Stage the verified binaries in node-pty's preferred lookup directory and
  // record the target understood by @electron/rebuild. Keep returning true:
  // false also disables electron-builder's production dependency collection.
  const { getAbi } = await import('node-abi')
  const release = path.join(pty, 'build', 'Release')
  fs.mkdirSync(release, { recursive: true })
  fs.cpSync(binaries, release, { recursive: true })
  fs.writeFileSync(path.join(release, '.forge-meta'), `win32--${arch}--${getAbi(electronVersion, 'electron')}`)
  console.log(`Using verified node-pty 1.1.0 Windows ${arch} Node-API prebuilds`)
  return true
}

function validateNodeApiBinary(file, arch) {
  const bytes = fs.readFileSync(file)
  const pe = bytes.length >= 64 ? bytes.readUInt32LE(60) : -1
  const machine = arch === 'arm64' ? 0xaa64 : 0x8664
  if (bytes.length < 64 || bytes.readUInt16LE(0) !== 0x5a4d || pe < 64 || pe + 6 > bytes.length
    || bytes.readUInt32LE(pe) !== 0x4550 || bytes.readUInt16LE(pe + 4) !== machine
    || !bytes.includes(Buffer.from('napi_register_module_v1'))) {
    throw new Error(`Invalid ${arch} Node-API prebuild: ${file}`)
  }
}
module.exports.validateNodeApiBinary = validateNodeApiBinary
