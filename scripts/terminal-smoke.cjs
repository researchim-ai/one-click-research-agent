const { randomBytes } = require('node:crypto')

/** Prove shell execution, not echoed input; then require a clean shell exit. */
async function checkTerminalHandshake(pty, options) {
  const { platform, cwd, env, timeoutMs = 10000, terminateOwnedProcess = () => {} } = options
  const root = env.SystemRoot || env.SYSTEMROOT || env.windir
  const shell = platform !== 'win32' ? '/bin/sh' : root
    ? require('node:path').win32.join(root, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe')
    : 'powershell.exe'
  const args = platform === 'win32' ? ['-NoLogo', '-NoProfile', '-NoExit'] : ['-i']
  const nonce = randomBytes(12).toString('hex')
  const marker = `OCA_PTY_${nonce}`
  const command = platform === 'win32'
    ? `Write-Output ('OCA_' + 'PTY_' + '${nonce}')\r`
    : `printf 'OCA_%s_%s\\n' 'PTY' '${nonce}'\r`
  const terminal = pty.spawn(shell, args, { cwd, cols: 80, rows: 24, env })
  let output = '', exitCode, acknowledged = false
  try {
    await new Promise((resolve, reject) => {
      let settled = false, vtTail = ''
      const diagnostics = () => JSON.stringify({ shell, pid: terminal.pid,
        phase: acknowledged ? 'waiting-for-exit' : 'waiting-for-reply',
        acknowledged, exitCode: exitCode ?? null, outputTail: output.slice(-2000) })
      const finish = error => {
        if (settled) return
        settled = true
        clearTimeout(timer)
        error ? reject(error) : resolve()
      }
      const timer = setTimeout(() => finish(new Error(`Electron terminal handshake timed out: ${diagnostics()}`)), timeoutMs)
      const check = () => {
        if (exitCode !== undefined && exitCode !== 0) finish(new Error(`Terminal failed: ${diagnostics()}`))
        else if (exitCode === 0 && acknowledged) finish()
      }
      terminal.onData(data => {
        if (settled) return
        output = (output + data).slice(-16000)
        const vt = vtTail + data
        if (exitCode === undefined) {
          for (const query of vt.matchAll(/\x1b\[(\?)?6n/g)) terminal.write(query[1] ? '\x1b[?1;1R' : '\x1b[1;1R')
        }
        // Retain an incomplete query only; a complete one must not be answered twice.
        vtTail = vt.match(/\x1b(?:\[(?:\??6?)?)?$/)?.[0] || ''
        if (!acknowledged && output.includes(marker)) {
          acknowledged = true
          if (exitCode === undefined) terminal.write('exit 0\r')
        }
        check()
      })
      terminal.onExit(event => { exitCode = event.exitCode; check() })
      terminal.write(command)
    })
    return { shell, acknowledged, exitCode }
  } finally {
    if (exitCode === undefined) {
      try { await terminateOwnedProcess(terminal.pid) } catch {}
    }
    try { terminal.kill() } catch {}
  }
}

module.exports = { checkTerminalHandshake }
