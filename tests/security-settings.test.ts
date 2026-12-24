import { expect, it, vi } from 'vitest'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

it('starts in standard mode, respects prior consent and fails closed on broken settings', async()=>{
  const root=fs.mkdtempSync(path.join(os.tmpdir(),'oca-safety-config-'))
  vi.stubEnv('OCA_DATA_DIR',root)
  try {
    async function read(raw?:string) {
      vi.resetModules()
      if (raw !== undefined) fs.writeFileSync(path.join(root,'config.json'),raw)
      const config=(await import('../electron/config')).load()
      return [config.approvalForCommands,config.approvalForFileOps]
    }
    expect(await read()).toEqual([false,false])
    expect(await read('{"approvalRequired":true}')).toEqual([true,true])
    expect(await read('{"approvalForCommands":false,"approvalForFileOps":true}')).toEqual([false,true])
    expect(await read('{"approvalRequired":false,"approvalForCommands":true}')).toEqual([true,false])
    expect(await read('{}')).toEqual([true,true])
    expect(await read('{')).toEqual([true,true])
  } finally {
    vi.unstubAllEnvs()
    vi.resetModules()
    fs.rmSync(root,{recursive:true,force:true})
  }
})

it('enables native search on fresh installs, preserving disabled, legacy and custom profiles', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'oca-search-config-'))
  vi.stubEnv('OCA_DATA_DIR', root)
  try {
    async function read(raw?: string) {
      vi.resetModules()
      if (raw !== undefined) fs.writeFileSync(path.join(root, 'config.json'), raw)
      return (await import('../electron/config')).load().webSearchProvider
    }
    expect(await read()).toBe('native-searxng')
    expect(await read('{"webSearchProvider":"disabled"}')).toBe('disabled')
    expect(await read('{"searxngBaseUrl":"http://localhost:9000"}')).toBe('custom-searxng')
    expect(await read('{"webSearchProvider":"managed-searxng"}')).toBe('managed-searxng')
    expect(await read('{}')).toBe('disabled')
    expect(await read('{')).toBe('disabled')
  } finally {
    vi.unstubAllEnvs()
    vi.resetModules()
    fs.rmSync(root, {recursive:true,force:true})
  }
})
