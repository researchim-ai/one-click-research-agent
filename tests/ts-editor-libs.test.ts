import { expect, it } from 'vitest'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { createTsHost, createLanguageService } from '../electron/ts-service'

it('loads standard libraries for editor completions and diagnostics', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'editor-libs-'))
  const file = path.join(root, 'sample.ts')
  const source = 'const labels: string[] = []; labels.map(v => v.trim()); document.title; const n: number = "wrong"'
  const host = createTsHost(root)
  host.fileOverrides.set(file, source)
  const service = createLanguageService(host)
  try {
    expect(service.getCompilerOptionsDiagnostics().filter(d => d.category === 1)).toEqual([])
    expect(service.getSemanticDiagnostics(file).map(d => d.code)).toEqual([2322])
    expect(service.getCompletionsAtPosition(file, source.indexOf('map'), {})?.entries.some(e => e.name === 'map')).toBe(true)
  } finally {
    service.dispose()
    fs.rmSync(root, { recursive: true, force: true })
  }
}, 15000)
