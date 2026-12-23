import { afterEach, expect, it } from 'vitest'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { importChatFiles, prepareChatAttachments } from '../electron/chat-attachments'
import { attachmentPrompt } from '../src/utils/chat-attachments'

const roots: string[] = []
async function fixture() { const root = await fs.mkdtemp(path.join(os.tmpdir(), 'chat-materials-')); roots.push(root); return root }
afterEach(async () => { await Promise.all(roots.splice(0).map(root => fs.rm(root, { recursive: true, force: true }))) })

it('sends bounded references rather than copying a large file into model input', async () => {
  const root = await fixture(), payload = 'PRIVATE_CONTENT_'.repeat(100000)
  await fs.writeFile(path.join(root, 'данные.csv'), payload)
  const [result] = await prepareChatAttachments(root, ['данные.csv'])
  expect(result.attachment).toMatchObject({ path: 'данные.csv', reader: 'read_file', size: Buffer.byteLength(payload) })
  const prompt = attachmentPrompt([result.attachment!], 'ru')
  expect(prompt.length).toBeLessThan(1500)
  expect(prompt).not.toContain('PRIVATE_CONTENT_')
  expect(prompt).toContain('содержимое ещё не прочитано')
  expect(prompt).toContain('limit=120')
})

it('uses document parsing for binary documents and rejects disguised binary text', async () => {
  const root = await fixture()
  await fs.writeFile(path.join(root, 'paper.PDF'), '%PDF\0')
  await fs.writeFile(path.join(root, 'report.docx'), Buffer.from([80,75,0,1]))
  await fs.writeFile(path.join(root, 'fake.txt'), Buffer.from([0,1,2]))
  await fs.writeFile(path.join(root, 'image.png'), Buffer.from([1,2,3]))
  const results = await prepareChatAttachments(root, ['paper.PDF','report.docx','fake.txt','image.png'])
  expect(results.slice(0,2).map(r => r.attachment?.reader)).toEqual(['parse_document','parse_document'])
  expect(results.slice(2).map(r => r.error)).toEqual(['unsupported','unsupported'])
})

it('reports missing files and directories independently, never silently dropping them', async () => {
  const root = await fixture()
  await fs.mkdir(path.join(root,'folder'))
  expect((await prepareChatAttachments(root,['missing.txt','folder'])).map(r => r.error)).toEqual(['unavailable','not_file'])
  await expect(prepareChatAttachments(root, Array(33).fill('missing.txt'))).rejects.toThrow('Invalid attachment request')
})

it('rejects traversal and symlinks to another workspace', async () => {
  const root = await fixture(), outside = await fixture()
  const target = path.join(outside,'secret.txt'); await fs.writeFile(target,'SECRET')
  const [direct] = await prepareChatAttachments(root,[path.relative(root,target)])
  expect(direct.error).toBe('outside_workspace')
  // Creating symlinks requires extra privileges on some Windows installations.
  if (process.platform !== 'win32') {
    await fs.symlink(target,path.join(root,'link.txt'))
    expect((await prepareChatAttachments(root,['link.txt']))[0].error).toBe('outside_workspace')
  }
})

it('bounds accepted material size without loading the body', async () => {
  const root = await fixture(), target = path.join(root,'huge.csv')
  const handle = await fs.open(target,'w'); await handle.truncate(33*1024*1024); await handle.close()
  expect((await prepareChatAttachments(root,['huge.csv']))[0].error).toBe('too_large')
})

it('does not reject UTF-8 characters cut by the bounded binary probe', async () => {
  const root = await fixture()
  await fs.writeFile(path.join(root,'text.txt'),'a'.repeat(4095)+'Я')
  expect((await prepareChatAttachments(root,['text.txt']))[0].attachment?.reader).toBe('read_file')
  await fs.writeFile(path.join(root,'invalid.txt'),Buffer.from([0xff,0xff]))
  expect((await prepareChatAttachments(root,['invalid.txt']))[0].error).toBe('unsupported')
  await fs.writeFile(path.join(root,'incomplete.txt'),Buffer.concat([Buffer.alloc(4095,97),Buffer.from([0xd0])]))
  expect((await prepareChatAttachments(root,['incomplete.txt']))[0].error).toBe('unsupported')
})

it('copies external files without overwrites and reuses project files', async () => {
  const root = await fixture(), folder = path.join(root,'attachments')
  await fs.mkdir(folder)
  const original = path.join(folder,'данные.csv')
  const sources = [path.join(await fixture(),'данные.csv'),path.join(await fixture(),'данные.csv')]
  await Promise.all([original,...sources].map((file,i)=>fs.writeFile(file,String(i))))
  const results = await importChatFiles(root,[original,...sources])
  expect(results.map(r=>r.name)).toEqual(['attachments/данные.csv','attachments/данные (2).csv','attachments/данные (3).csv'])
  expect(await Promise.all(results.map(r=>fs.readFile(r.path!,'utf8')))).toEqual(['0','1','2'])
  const prepared = await prepareChatAttachments(root,results.map(r=>r.path!))
  expect(prepared.map(r=>r.attachment?.path)).toEqual(results.map(r=>r.name))
  await fs.writeFile(sources[0],'changed')
  expect(await fs.readFile(results[1].path!,'utf8')).toBe('1')
})

it('rejects invalid imports individually before copying',async()=>{
  const root = await fixture(), dir = await fixture()
  const image = path.join(dir,'bad.png'), paper = path.join(dir,'paper.md')
  await fs.writeFile(image,'bad')
  await fs.writeFile(paper,'text')
  const results = await importChatFiles(root,[dir,image,paper])
  expect(results.map(r=>r.error)).toEqual(['not_file','unsupported',undefined])
  expect(await fs.readdir(path.join(root,'attachments'))).toEqual(['paper.md'])
  await expect(importChatFiles(root,Array(33).fill(paper))).rejects.toThrow()
})

it('refuses a redirected attachments directory',async()=>{
  const root = await fixture(), outside = await fixture(), file = path.join(await fixture(),'note.txt')
  await fs.writeFile(file,'text')
  await fs.symlink(outside,path.join(root,'attachments'),process.platform==='win32'?'junction':'dir')
  expect((await importChatFiles(root,[file]))[0].error).toBe('copy_failed')
  expect(await fs.readdir(outside)).toEqual([])
})
