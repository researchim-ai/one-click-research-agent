import { it, expect } from 'vitest'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { activateInstall, findExtractedServer, findInstalledServer, readActiveInstall } from '../electron/llama-install'

it('selects the activated CUDA binary and its metadata instead of the alphabetically first old Vulkan release', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'llama-install-'))
  try {
    for (const dir of ['llama-b10061', 'new-cuda/llama-b12900']) {
      fs.mkdirSync(path.join(root, dir), { recursive: true }); fs.writeFileSync(path.join(root, dir, 'llama-server'), '')
    }
    fs.writeFileSync(path.join(root, '.release-tag'), 'b10061')
    expect(findInstalledServer(root, 'llama-server')).toBe(path.join(root, 'llama-b10061/llama-server'))
    const active = { binary: 'new-cuda/llama-b12900/llama-server', tag: 'b12900', variant: 'ubuntu-cuda-12.8-x64' }
    activateInstall(root, active)
    expect(readActiveInstall(root)).toEqual(active)
    expect(findInstalledServer(root, 'llama-server')).toBe(path.resolve(root, active.binary))
    // Missing selected binary must not fall through to an old, incompatible backend.
    fs.rmSync(path.resolve(root, active.binary))
    expect(findInstalledServer(root, 'llama-server')).toBeNull()
  } finally { fs.rmSync(root, { recursive: true, force: true }) }
})

it('keeps the previous install selected when staging is incomplete or activation fails', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'llama-install-'))
  try {
    fs.writeFileSync(path.join(root, 'llama-server'), '')
    const original = { binary: 'llama-server', tag: 'b10061', variant: 'ubuntu-vulkan-x64' }
    activateInstall(root, original)
    const stage = path.join(root, '.staging'); fs.mkdirSync(stage)
    expect(findExtractedServer(stage, 'llama-server')).toBeNull()
    expect(() => activateInstall(root, { ...original, binary: '.staging/llama-server' })).toThrow('missing')
    expect(readActiveInstall(root)).toEqual(original)
    expect(findInstalledServer(root, 'llama-server')).toBe(path.join(root, 'llama-server'))
  } finally { fs.rmSync(root, { recursive: true, force: true }) }
})

it('refuses an active marker pointing outside the install directory', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'llama-install-'))
  try {
    fs.writeFileSync(path.join(root, '.active-install.json'), JSON.stringify({ binary: '../other/llama-server', tag: 'b12900', variant: 'cuda' }))
    expect(() => findInstalledServer(root, 'llama-server')).toThrow('outside')
  } finally { fs.rmSync(root, { recursive: true, force: true }) }
})
