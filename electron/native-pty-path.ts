import { win32 } from 'node:path'

/** ConPTY's worker_threads entry must have a real filesystem __dirname. */
export function nativePtyEntry(entry: string, platform: string = process.platform): string {
  return platform === 'win32' ? entry.replace(/([\\/])app\.asar([\\/])/, '$1app.asar.unpacked$2') : entry
}

// node-pty 1.1.0 skips the last PATH entry when resolving a bare shell name.
export function windowsPowerShell(root: string | undefined): string {
  return root ? win32.join(root, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe') : 'powershell.exe'
}
