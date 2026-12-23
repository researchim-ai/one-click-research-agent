// electron-builder omits declarations by default. The editor uses the actual
// standard library (including lib references) from its runtime TypeScript.
module.exports = function onNodeModuleFile(file) {
  return /(?:^|[\\/])typescript[\\/]lib[\\/]lib(?:\.[\w.-]+)?\.d\.ts$/.test(file)
}
