import fs from 'node:fs'
import path from 'node:path'
import { workspaceFile } from './workspace-files'
import { AsyncLocalStorage } from 'node:async_hooks'

// A tripwire for explicit high-risk requests, not a parser or isolation boundary.
// Evaluate the rendered command before requesting consent AND before spawning.
const critical = [
  /(?:^|[\s/\\;|&(`])(?:sudo|sudoedit|doas|pkexec|su|runas|gsudo)(?:\.exe)?(?=$|[\s;|&)])/i,
  /(?:-|\/)verb\s*[:=]?\s*runas\b/i,
  /--break-system-packages\b|\bPIP_BREAK_SYSTEM_PACKAGES\s*=/i,
  /\b(?:apt(?:-get)?|dnf|yum|pacman|zypper|apk)\s+(?:-[^\s]+\s+)*(?:install|upgrade|update|remove|purge|add|del|-S\w*)\b/i,
  /\brm\s+(-[a-zA-Z]*f[a-zA-Z]*\s+)?\//,
  /\bmkfs\b|\bdd\s+.*of=\/dev|>\s*\/dev\/sd/i,
  /\bchmod\s+777\s+\/|\bchown\s+.*\s+\//,
  /\b(?:curl|wget)\b.*\|\s*(?:(?:ba|z|da)?sh|pwsh|powershell)\b/i,
  /\b(?:format-volume|clear-disk|initialize-disk|diskpart|stop-computer|restart-computer|shutdown|reboot|poweroff|halt)(?:\.exe)?(?=\s|$|[;&|])/i,
  /\bformat(?:\.com)?\s+[a-z]:/i,
]
export function blockedCommand(command: string): boolean {
  if (typeof command !== 'string') return true
  const normalized = command.replace(/\\\r?\n/g, '').replace(/['"]/g, '')
  return critical.some(rule => rule.test(normalized))
}

export const commandDenied = 'Command blocked by safety policy. Do not retry or bypass it. Use a project-local alternative without elevated privileges, or report the blocker.'

export function renderCommand(template: string, args: Record<string, unknown>) {
  let command = template
  for (const [key, val] of Object.entries(args)) command = command.split('{{' + key + '}}').join(String(val))
  return command
}

// Do not pass credentials, desktop IPC, shell startup hooks or runtime injection
// variables into agent commands. A host process still has the user's file access.
export function commandEnv(input: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {}
  for (const [key,value] of Object.entries(input)) {
    if (/^(PATH|PATHEXT|SYSTEMROOT|WINDIR|COMSPEC|SYSTEMDRIVE|USERPROFILE|APPDATA|LOCALAPPDATA|PROGRAMFILES(?:\(X86\))?|HOMEDRIVE|HOMEPATH|HOME|USER|USERNAME|SHELL|TMPDIR|TEMP|TMP|LANG|LANGUAGE|LC_\w+|TZ|TERM|FORCE_COLOR|VIRTUAL_ENV|CONDA_PREFIX|CUDA_HOME|CUDA_PATH|CUDA_VISIBLE_DEVICES)$/i.test(key)) env[key] = value
  }
  return env
}

type Execution = { command: string; workspace: string; isolated: boolean; used?: boolean }
const dispatch = new AsyncLocalStorage<Execution | null>()
export function withCommandDecision<T>(decision: Execution | null, action: () => T): T {
  return dispatch.run(decision, action)
}
export function claimCommand(command: string) {
  if (blockedCommand(command)) throw new Error(commandDenied)
  const decision = dispatch.getStore()
  // Standalone low-level callers (tests/CLI) have no agent dispatch scope.
  if (decision === undefined) return
  if (!decision || decision.used || command !== decision.command) throw new Error('Missing matching one-time command authorization')
  decision.used = true
  return decision
}

// Convenience policy for trusted projects. Project scripts, tests and dependency
// installers can themselves run arbitrary code with the desktop user's rights.
export function standardProjectCommand(command: string, workspace: string, cwd = '.'): boolean {
  if (process.platform !== 'win32' && process.platform !== 'linux' && process.platform !== 'darwin') return false
  if (blockedCommand(command) || !/^[\p{L}\p{N}_.@/\\=+ -]+$/u.test(command) || /[\r\n]/.test(command)) return false
  const [bin,...args] = command.trim().split(/ +/)
  try {
    const dir = workspaceFile(workspace,cwd)
    if (dir === path.parse(dir).root || args.some(arg => arg.includes('..') || arg.includes('~'))) return false
    for (const arg of args) {
      const value = arg.slice(arg.lastIndexOf('=')+1)
      if (/^[\\/]|(?:^|[\\/])\.\.(?:[\\/]|$)|(?:^|[\\/])\.(?:git|agent|ssh)(?:[\\/]|$)/i.test(value)) return false
      if (value && !value.startsWith('-')) workspaceFile(workspace,path.resolve(dir,value))
    }
    if (/^(ls|wc|head|tail|cat|stat|du|uname|whoami|id|echo|pwd)$/.test(bin)) return true
    if (bin === 'pytest') return true
    if (bin === 'npm') return /^(test|run (test|build|lint|typecheck))$/.test(args.join(' '))
    if (bin === 'node') return /^[^-].*\.[cm]?js$/.test(args[0] ?? '')
    const localPython = /^(?:\.\/)?\.venv\/(?:bin\/python3?|Scripts\/python\.exe)$/.test(bin.replaceAll('\\','/'))
    if (!localPython && !/^python(?:3(?:\.\d+)?)?$/.test(bin)) return false
    if (/^[^-].*\.py$/.test(args[0] ?? '')) return true
    if (args[0] !== '-m') return false
    if (args[1] === 'pytest' || args[1] === 'unittest') return true
    if (args[1] === 'venv') return args.length === 3 && args[2] === '.venv'
    if (!localPython || args[1] !== 'pip' || args[2] !== 'install' || args.length < 4) return false
    if (!fs.statSync(workspaceFile(workspace,path.join(dir,'.venv','pyvenv.cfg'))).isFile()) return false
    const packages = args.slice(3)
    return packages.every(p=>/^[a-z0-9][a-z0-9_.-]*(?:==[a-z0-9_.+-]+)?$/i.test(p))
      || packages.length === 2 && packages[0] === '-r' && packages[1].endsWith('.txt')
  } catch { return false }
}
