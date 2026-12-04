// Also repair the npm tarball's helper mode for macOS development installs.
if (process.platform === 'darwin') {
  const path = require('node:path')
  require('../build/afterPack.cjs').repairMacPtyHelpers(path.dirname(require.resolve('node-pty/package.json')))
}
