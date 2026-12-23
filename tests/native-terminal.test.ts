import { it, expect, vi } from 'vitest'
import fs from 'node:fs'
import path from 'node:path'
import os from 'node:os'
import { createRequire } from 'node:module'
import { nativePtyEntry, windowsPowerShell } from '../electron/native-pty-path'

const require = createRequire(import.meta.url)
const afterPack = require('../build/afterPack.cjs')
const { checkTerminalHandshake } = require('../scripts/terminal-smoke.cjs')
const { packagedExecutable, packagedPtyRequest } = require('../scripts/runtime-layout.cjs')

it.each([
  ['win32', 'C:\\Agent\\resources', 'C:\\Agent\\one-click-research-agent.exe'],
  ['darwin', '/Agent.app/Contents/Resources', '/Agent.app/Contents/MacOS/one-click-research-agent'],
  ['linux', '/opt/agent/resources', '/opt/agent/one-click-research-agent'],
])('uses the shipped executable on %s', (platform, resources, expected) => {
  expect(packagedExecutable(resources, platform, 'one-click-research-agent')).toBe(expected)
})

it.each(['linux', 'darwin', 'win32'])('matches the application PTY layout on %s', platform => {
  const resources = path.join(os.tmpdir(), 'Resources')
  const virtualEntry = path.join(resources, 'app.asar', 'node_modules', 'node-pty', 'lib', 'index.js')
  const entry = nativePtyEntry(virtualEntry, platform)
  const request = packagedPtyRequest(resources, platform)
  if (platform === 'darwin') {
    expect(request).not.toContain('app.asar.unpacked')
    expect(entry).not.toContain('app.asar.unpacked')
  } else if (platform === 'win32') {
    expect(entry).toBe(path.join(request, 'lib', 'index.js'))
    expect(nativePtyEntry(entry, platform)).toBe(entry)
  }
})

it('rewrites Windows ASAR entries once while preserving development paths', () => {
  expect(nativePtyEntry('C:\\App\\app.asar\\node_modules\\node-pty\\lib\\index.js', 'win32'))
    .toBe('C:\\App\\app.asar.unpacked\\node_modules\\node-pty\\lib\\index.js')
  expect(nativePtyEntry('C:\\Project\\node_modules\\node-pty\\lib\\index.js', 'win32'))
    .toBe('C:\\Project\\node_modules\\node-pty\\lib\\index.js')
})

it.skipIf(process.platform === 'win32')('repairs staged macOS helper permissions without changing the source copy', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mac-pty-permissions-'))
  try {
    const resources = path.join(dir, 'Agent.app', 'Contents', 'Resources')
    const workerDir = path.join(resources, 'app.asar.unpacked', 'dist-electron')
    fs.mkdirSync(workerDir, { recursive: true })
    fs.writeFileSync(path.join(workerDir, 'agent-worker.js'), 'fixture')
    const ptyRoot = path.join(resources, 'app.asar.unpacked', 'node_modules', 'node-pty')
    const source = path.join(dir, 'source-helper')
    fs.writeFileSync(source, 'fixture'); fs.chmodSync(source, 0o644)
    const helpers = ['build/Release/spawn-helper', 'prebuilds/darwin-arm64/spawn-helper', 'prebuilds/darwin-x64/spawn-helper']
    for (const relative of helpers) {
      const file = path.join(ptyRoot, relative)
      fs.mkdirSync(path.dirname(file), { recursive: true }); fs.copyFileSync(source, file)
    }
    const contents = path.join(dir, 'contents')
    for (const entry of ['package.json', 'dist/index.html', 'dist-electron/main.js', 'dist-electron/preload.js',
      ...['typescript.js', 'lib.esnext.full.d.ts', 'lib.es5.d.ts', 'lib.dom.d.ts'].map(name => 'node_modules/typescript/lib/' + name)]) {
      const target = path.join(contents, entry)
      fs.mkdirSync(path.dirname(target), { recursive: true })
      fs.writeFileSync(target, 'fixture')
    }
    await require('@electron/asar').createPackage(contents, path.join(resources, 'app.asar'))
    await afterPack({ electronPlatformName: 'darwin', appOutDir: dir, packager: { getResourcesDir: () => resources } })
    for (const relative of helpers) expect(fs.statSync(path.join(ptyRoot, relative)).mode & 0o777).toBe(0o755)
    expect(fs.statSync(source).mode & 0o777).toBe(0o644)
  } finally { fs.rmSync(dir, { recursive: true, force: true }) }
})

it('fails packaging clearly when the macOS helper is absent', async () => {
  await expect(afterPack({ electronPlatformName: 'darwin', appOutDir: '/missing', packager: {
    getResourcesDir: () => path.join(os.tmpdir(), 'missing-pty-fixture-' + Date.now()),
  } })).rejects.toThrow('Missing macOS node-pty spawn-helper')
})

it('fails Windows packaging when the worker resource is absent', async () => {
  await expect(afterPack({ electronPlatformName: 'win32', appOutDir: '/missing', packager: {
    getResourcesDir: () => path.join(os.tmpdir(), 'missing-worker-fixture-' + Date.now()),
  } })).rejects.toThrow('Packaged agent worker is missing')
})

function fixture(mode: 'reply' | 'echo' | 'no-exit' | 'failed-exit', queries = false) {
  let onData = (_data: string) => {}, onExit = (_event: { exitCode: number }) => {}
  let command = '', commandCount = 0
  const writes: string[] = []
  const terminal = { pid: 12345, kill: vi.fn(), onData(cb: typeof onData) { onData = cb },
    onExit(cb: typeof onExit) { onExit = cb }, write(data: string) {
      writes.push(data)
      if (data.startsWith('\x1b')) return
      if (data.startsWith('exit')) {
        if (mode !== 'no-exit') queueMicrotask(() => onExit({ exitCode: mode === 'failed-exit' ? 7 : 0 }))
        return
      }
      command = data; commandCount++
      queueMicrotask(() => {
        onData(data) // Echo alone must never pass the execution check.
        if (queries) { onData('\x1b['); onData('6n'); onData('prompt> ') }
        if (mode !== 'echo') {
          const nonce = data.match(/[a-f0-9]{24}/)![0]
          onData('OCA_P'); onData(`TY_${nonce}\r\n`)
        }
      })
    } }
  const spawn = vi.fn(() => terminal)
  return { pty: { spawn }, terminal, writes, command: () => command, count: () => commandCount }
}

it.each(['linux', 'darwin', 'win32'])('requires a computed shell reply and zero exit on %s', async platform => {
  const f = fixture('reply', true)
  const result = await checkTerminalHandshake(f.pty, { platform, cwd: os.tmpdir(), env: {}, timeoutMs: 100 })
  expect(result).toMatchObject({ acknowledged: true, exitCode: 0 })
  expect(f.count()).toBe(1)
  expect(f.command()).not.toContain('OCA_PTY_')
  expect(f.writes.filter(data => data === '\x1b[1;1R')).toHaveLength(1)
  expect(f.writes).toContain('exit 0\r')
  expect(f.terminal.kill).toHaveBeenCalledOnce()
})

it.each(['echo', 'no-exit', 'failed-exit'] as const)('rejects %s and cleans up the owned terminal', async mode => {
  const f = fixture(mode), terminateOwnedProcess = vi.fn()
  await expect(checkTerminalHandshake(f.pty, { platform: 'win32', cwd: os.tmpdir(), env: {}, timeoutMs: 30,
    terminateOwnedProcess })).rejects.toThrow(mode === 'failed-exit' ? 'Terminal failed' : 'handshake timed out')
  expect(f.terminal.kill).toHaveBeenCalledOnce()
  if (mode !== 'failed-exit') expect(terminateOwnedProcess).toHaveBeenCalledWith(12345)
})

it('uses the system PowerShell even when its directory is last on PATH', async () => {
  const f = fixture('reply')
  const SystemRoot = 'D:\\Windows'
  const expected = 'D:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe'
  expect(windowsPowerShell(SystemRoot)).toBe(expected)
  await checkTerminalHandshake(f.pty, { platform:'win32', cwd:os.tmpdir(), env:{SystemRoot,Path:path.win32.dirname(expected)} })
  expect(f.pty.spawn).toHaveBeenCalledWith(expected, expect.any(Array), expect.any(Object))
})
