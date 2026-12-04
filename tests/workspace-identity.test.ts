import { it, expect } from 'vitest'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { normalizeWorkspaceIdentity, canonicalWorkspaceIdentity } from '../electron/workspace-identity'
import { journalFile } from '../electron/durable-run'
import { getSourceTracker } from '../electron/sources'

it('normalizes Windows drive and namespace aliases without lowercasing directory names', () => {
  expect(normalizeWorkspaceIdentity('c:\\Users\\Name\\My Project', 'win32')).toBe('C:\\Users\\Name\\My Project')
  expect(normalizeWorkspaceIdentity('\\\\?\\c:\\Users\\Name\\My Project', 'win32')).toBe('C:\\Users\\Name\\My Project')
  expect(normalizeWorkspaceIdentity('\\\\?\\UNC\\Server\\Share\\Folder', 'win32')).toBe('\\\\Server\\Share\\Folder')
  expect(normalizeWorkspaceIdentity('\\\\?\\Volume{1234}\\Folder', 'win32')).toBe('\\\\?\\Volume{1234}\\Folder')
  expect(normalizeWorkspaceIdentity('C:/CaseSensitive/Folder/../Item', 'win32')).toBe('C:\\CaseSensitive\\Item')
  expect(normalizeWorkspaceIdentity('C:\\Work\\Foo', 'win32')).not.toBe(normalizeWorkspaceIdentity('C:\\Work\\foo', 'win32'))
})

it('shares journal and source identity through a real directory symlink or Windows junction', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'workspace-identity-'))
  try {
    const workspace = path.join(dir, 'Проект с пробелами'), alias = path.join(dir, 'alias')
    fs.mkdirSync(workspace)
    fs.symlinkSync(workspace, alias, process.platform === 'win32' ? 'junction' : 'dir')
    expect(canonicalWorkspaceIdentity(alias)).toBe(canonicalWorkspaceIdentity(workspace))
    expect(journalFile(alias, 'session')).toBe(journalFile(workspace, 'session'))
    expect(getSourceTracker('same', alias)).toBe(getSourceTracker('same', workspace))
  } finally { fs.rmSync(dir, { recursive: true, force: true }) }
})
