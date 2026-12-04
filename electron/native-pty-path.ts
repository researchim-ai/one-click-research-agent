/** ConPTY's worker_threads entry must have a real filesystem __dirname. */
export function nativePtyEntry(entry: string, platform: string = process.platform): string {
  return platform === 'win32' ? entry.replace(/([\\/])app\.asar([\\/])/, '$1app.asar.unpacked$2') : entry
}
