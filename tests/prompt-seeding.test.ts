import { it, expect } from 'vitest'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { createHash } from 'node:crypto'
import { seedUserPromptsDir, getRawPrompt, defaultPromptText, savePromptOverride } from '../electron/prompts'

it('reloads same-size prompt and provenance edits even when filesystem timestamps are unchanged', () => {
  const previous = process.env.OCA_DATA_DIR
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'prompt-timestamps-'))
  process.env.OCA_DATA_DIR = dir
  try {
    const prompts = seedUserPromptsDir(), id = 'system.compact'
    const file = path.join(prompts, id + '.md'), manifest = path.join(prompts, '.seeded-defaults.json')
    const timestamp = new Date('2001-01-01T00:00:00Z')
    const original = fs.readFileSync(file, 'utf8')
    fs.utimesSync(file, timestamp, timestamp)
    fs.utimesSync(manifest, timestamp, timestamp)
    expect(getRawPrompt(id).source).toBe('default')

    const custom = 'X' + original.slice(1)
    fs.writeFileSync(file, custom)
    fs.utimesSync(file, timestamp, timestamp)
    expect(fs.statSync(file).size).toBe(Buffer.byteLength(original))
    expect(getRawPrompt(id)).toMatchObject({ source: 'user', text: custom.trimEnd() })

    const provenance = JSON.parse(fs.readFileSync(manifest, 'utf8'))
    provenance[id] = createHash('sha256').update(custom.trimEnd()).digest('hex')
    const originalSize = fs.statSync(manifest).size
    fs.writeFileSync(manifest, JSON.stringify(provenance, null, 2) + '\n')
    fs.utimesSync(manifest, timestamp, timestamp)
    expect(fs.statSync(manifest).size).toBe(originalSize)
    expect(getRawPrompt(id)).toMatchObject({ source: 'default', text: defaultPromptText(id) })
  } finally {
    if (previous === undefined) delete process.env.OCA_DATA_DIR; else process.env.OCA_DATA_DIR = previous
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

it('keeps untouched seeded copies on current defaults while preserving real and legacy custom overrides',()=>{
  const previous=process.env.OCA_DATA_DIR, dir=fs.mkdtempSync(path.join(os.tmpdir(),'prompt-seeding-'))
  process.env.OCA_DATA_DIR=dir
  try {
    const prompts=seedUserPromptsDir(), id='system.compact', file=path.join(prompts,id+'.md')
    expect(getRawPrompt(id).source).toBe('default')
    const old='An untouched copy from an earlier release.'
    fs.writeFileSync(file,old+'\n')
    const manifest=path.join(prompts,'.seeded-defaults.json'), data=JSON.parse(fs.readFileSync(manifest,'utf8'))
    data[id]=createHash('sha256').update(old).digest('hex');fs.writeFileSync(manifest,JSON.stringify(data))
    expect(getRawPrompt(id).text).toBe(defaultPromptText(id))
    seedUserPromptsDir();expect(fs.readFileSync(file,'utf8').trim()).toBe(defaultPromptText(id).trim())
    savePromptOverride(id,'My explicitly customized prompt.')
    seedUserPromptsDir();expect(getRawPrompt(id)).toMatchObject({source:'user',text:'My explicitly customized prompt.'})
    fs.writeFileSync(manifest,'null')
    expect(getRawPrompt(id).source).toBe('user')
  } finally {
    if(previous===undefined)delete process.env.OCA_DATA_DIR;else process.env.OCA_DATA_DIR=previous
    fs.rmSync(dir,{recursive:true,force:true})
  }
})
