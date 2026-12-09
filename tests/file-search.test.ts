import { it, expect } from 'vitest'
import fs from 'node:fs'
import path from 'node:path'
import os from 'node:os'
import { createHash } from 'node:crypto'
import { beginTask, updateTask, verifyTask } from '../electron/task-state'
import { matchesFileGlob } from '../electron/file-search'
import { executeTool } from '../electron/tools'
it.each([['*.ts','src/a.ts',true],['src/**/*.py','src/a.py',true],['src/**/*.py','src/deep/a.py',true],['src/*.py','src/deep/a.py',false],['a?.txt','ab.txt',true],['$(anything)','anything',false],['*.ts','src/a.js',false]])('matches portable glob %s against %s', (pattern, name, expected) => { expect(matchesFileGlob(pattern, name)).toBe(expected) })
it('performs actual file-tool CRUD and search without shell interpretation or UI', () => {
  const ws = fs.mkdtempSync(path.join(os.tmpdir(), 'file-tools-'))
  try {
    expect(executeTool('create_directory',{path:'nested'},ws)).not.toContain('Error:')
    expect(executeTool('write_file',{path:'nested/result.txt',content:'ORIGINAL'},ws)).not.toContain('Error:')
    expect(executeTool('edit_file',{path:'nested/result.txt',old_string:'ORIGINAL',new_string:'EDITED'},ws)).not.toContain('Error:')
    expect(executeTool('append_file',{path:'nested/result.txt',content:'_APPENDED'},ws)).not.toContain('Error:')
    expect(executeTool('read_file',{path:'nested/result.txt'},ws)).toContain('EDITED_APPENDED')
    expect(executeTool('list_directory',{depth:2},ws)).toContain('result.txt')
    expect(executeTool('find_files',{pattern:'nested/**/*.txt',type:'name'},ws)).toContain('result.txt')
    // These are hostile search data, never executable shell expressions.
    expect(executeTool('find_files',{pattern:'$(node -e "process.exit(17)")',type:'name'},ws)).toContain('No files matching')
    expect(executeTool('delete_file',{path:'nested/result.txt'},ws)).not.toContain('Error:')
    expect(fs.existsSync(path.join(ws,'nested/result.txt'))).toBe(false)
  } finally { fs.rmSync(ws,{recursive:true,force:true}) }
})

it('returns a full-byte hash even for partial reads so unchanged files can be verified without a shell', () => {
  const ws = fs.mkdtempSync(path.join(os.tmpdir(), 'file-fingerprint-'))
  try {
    const bytes = Buffer.from('\uFEFFЁж\r\nСкрытая строка\r\n', 'utf8')
    fs.writeFileSync(path.join(ws,'input.txt'),bytes)
    const read = executeTool('read_file',{path:'input.txt',offset:1,limit:1},ws)
    const hash = createHash('sha256').update(bytes).digest('hex')
    expect(read).toContain('SHA256: '+hash)
    expect(read).not.toContain('Скрытая строка')
    const task = updateTask(beginTask(undefined,'Keep the input unchanged','general'),{criteria:[{id:'unchanged',title:'Original bytes unchanged'}]})
    const check = {criterion_id:'unchanged',kind:'sha256' as const,path:'input.txt',sha256:hash}
    expect(verifyTask(task,[check],ws).checks[0].passed).toBe(true)
    fs.appendFileSync(path.join(ws,'input.txt'),'changed')
    expect(verifyTask(task,[check],ws).checks[0].passed).toBe(false)
  } finally { fs.rmSync(ws,{recursive:true,force:true}) }
})

it('marks missing file operations as failures instead of successful evidence', async () => {
  const { ToolRegistry } = await import('../electron/tool-registry')
  const { TOOL_DEFINITIONS, executeToolAsync } = await import('../electron/tools')
  const registry = new ToolRegistry(TOOL_DEFINITIONS), ws = fs.mkdtempSync(path.join(os.tmpdir(), 'file-missing-'))
  try {
    for (const [name, args] of [
      ['read_file', { path: 'missing.txt' }],
      ['edit_file', { path: 'missing.txt', old_string: 'old', new_string: 'new' }],
      ['delete_file', { path: 'missing.txt' }],
      ['parse_document', { path: 'missing.pdf' }],
    ] as const) {
      const result = await registry.execute(name, args, () => name === 'parse_document' ? executeToolAsync(name, args, ws) : executeTool(name, args, ws))
      expect(result, name).toMatchObject({ isError: true, errorCode: 'execution_error' })
      expect(result.content).toContain('File not found:')
    }
  } finally { fs.rmSync(ws, { recursive: true, force: true }) }
})

it('reads research artifacts through the same legacy run alias as research tools without replacing exact paths',()=>{
  const ws=fs.mkdtempSync(path.join(os.tmpdir(),'research-read-alias-'))
  try {
    const raw='.research/legacy_run',canonical='.research/legacy-run'
    fs.mkdirSync(path.join(ws,canonical,'fulltext'),{recursive:true})
    fs.writeFileSync(path.join(ws,canonical,'run.json'),'{}')
    fs.writeFileSync(path.join(ws,canonical,'fulltext/source.md'),'OBSERVED_CANONICAL_TEXT')
    const read=executeTool('read_file',{path:raw+'/fulltext/source.md'},ws)
    expect(read).toContain('OBSERVED_CANONICAL_TEXT')
    expect(read).toContain(canonical+'/fulltext/source.md')
    fs.mkdirSync(path.join(ws,raw,'fulltext'),{recursive:true})
    fs.writeFileSync(path.join(ws,raw,'fulltext/source.md'),'EXACT_LEGACY_TEXT')
    expect(executeTool('read_file',{path:raw+'/fulltext/source.md'},ws)).toContain('EXACT_LEGACY_TEXT')
    expect(executeTool('read_file',{path:'../outside.md'},ws)).toContain('Error:')
    expect(fs.existsSync(path.join(ws,canonical,'outside.md'))).toBe(false)
  }finally{fs.rmSync(ws,{recursive:true,force:true})}
})

it('searches source content without an installed ripgrep and bounds regex execution',async()=>{
 const {findFileContentsFallback}=await import('../electron/file-search')
 const root=fs.mkdtempSync(path.join(os.tmpdir(),'content-fallback-'))
 try{
  const file=path.join(root,'Источник с пробелами.md');fs.writeFileSync(file,'Первая строка\nObserved benchmark result: 42\nLast line')
  const result=findFileContentsFallback(file,'benchmark result: [0-9]+')
  expect(result).toContain(':2:Observed benchmark result: 42')
  expect(findFileContentsFallback(file,'[invalid')).toContain('Invalid content regex')
  fs.writeFileSync(file,'a'.repeat(100000)+'!')
  expect(findFileContentsFallback(file,'(a+)+$',1000)).toContain('timed out')
 }finally{fs.rmSync(root,{recursive:true,force:true,maxRetries:5,retryDelay:100})}
},15000)
