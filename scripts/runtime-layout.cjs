const path = require('node:path')

function packagedExecutable(resources, platform, name) {
  const paths = platform === 'win32' ? path.win32 : path.posix
  if (platform === 'darwin') return paths.join(resources, '..', 'MacOS', name)
  return paths.join(resources, '..', name + (platform === 'win32' ? '.exe' : ''))
}

function packagedPtyRequest(resources, platform = process.platform) {
  // macOS's helper rewrites app.asar once. Windows's ConPTY worker, in
  // contrast, needs __dirname on the real filesystem for worker_threads.
  return path.join(resources, platform === 'darwin' ? 'app.asar' : 'app.asar.unpacked', 'node_modules', 'node-pty')
}

module.exports = { packagedExecutable, packagedPtyRequest }
