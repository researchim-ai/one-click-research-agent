import { it, expect } from 'vitest'
import fs from 'node:fs'
import path from 'node:path'
import os from 'node:os'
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
