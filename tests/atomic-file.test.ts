import { it, expect, vi } from 'vitest'
import fs from 'node:fs'
import path from 'node:path'
import os from 'node:os'
import { writeFileAtomic, replaceFileSync, removeOwnedFileSync } from '../electron/atomic-file'

it('preserves the previous checkpoint if replacement fails and cleans up staging files', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'atomic-checkpoint-')), file = path.join(dir, 'session.json')
  try {
    writeFileAtomic(file, JSON.stringify({ version: 1 }))
    const rename = vi.spyOn(fs, 'renameSync').mockImplementationOnce(() => { throw new Error('injected rename failure') })
    expect(() => writeFileAtomic(file, JSON.stringify({ version: 2 }))).toThrow('injected rename failure')
    rename.mockRestore()
    expect(JSON.parse(fs.readFileSync(file, 'utf8'))).toEqual({ version: 1 })
    expect(fs.readdirSync(dir)).toEqual(['session.json'])
    writeFileAtomic(file, JSON.stringify({ version: 3 }))
    expect(JSON.parse(fs.readFileSync(file, 'utf8'))).toEqual({ version: 3 })
  } finally { vi.restoreAllMocks(); fs.rmSync(dir, { recursive: true, force: true }) }
})

it('retries Windows sharing violations while preserving replacement semantics', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'windows-replace-'))
  const source = path.join(dir, 'staged.tmp'), destination = path.join(dir, 'session.json')
  try {
    fs.writeFileSync(source, 'new'); fs.writeFileSync(destination, 'old')
    const rename = fs.renameSync.bind(fs)
    const spy = vi.spyOn(fs, 'renameSync').mockImplementationOnce(() => { throw Object.assign(new Error('busy'), { code: 'EPERM' }) })
      .mockImplementationOnce(() => { throw Object.assign(new Error('busy'), { code: 'EBUSY' }) }).mockImplementation(rename)
    replaceFileSync(source, destination, 'win32')
    expect(spy).toHaveBeenCalledTimes(3)
    expect(fs.readFileSync(destination, 'utf8')).toBe('new')
  } finally { vi.restoreAllMocks(); fs.rmSync(dir, { recursive: true, force: true }) }
})

it('bounds Windows retries and never deletes the previous checkpoint on permanent failure', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'windows-replace-denied-'))
  try {
    const source = path.join(dir, 'staged.tmp'), destination = path.join(dir, 'session.json')
    fs.writeFileSync(source, 'new'); fs.writeFileSync(destination, 'old')
    const spy = vi.spyOn(fs, 'renameSync').mockImplementation(() => { throw Object.assign(new Error('denied'), { code: 'EACCES' }) })
    expect(() => replaceFileSync(source, destination, 'win32')).toThrow('denied')
    expect(spy).toHaveBeenCalledTimes(4)
    expect(fs.readFileSync(destination, 'utf8')).toBe('old')
  } finally { vi.restoreAllMocks(); fs.rmSync(dir, { recursive: true, force: true }) }
})

it('retries removal of an owned Windows staging file and tolerates an already removed file', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'owned-staging-')), file = path.join(dir, 'owned.tmp')
  try {
    fs.writeFileSync(file, 'staged')
    const original = fs.unlinkSync.bind(fs)
    const unlink = vi.spyOn(fs, 'unlinkSync').mockImplementationOnce(() => { throw Object.assign(new Error('sharing violation'), { code: 'EBUSY' }) }).mockImplementation(original)
    removeOwnedFileSync(file, 'win32')
    expect(unlink).toHaveBeenCalledTimes(2)
    expect(fs.existsSync(file)).toBe(false)
    expect(() => removeOwnedFileSync(file, 'win32')).not.toThrow()
  } finally { vi.restoreAllMocks(); fs.rmSync(dir, { recursive: true, force: true }) }
})
