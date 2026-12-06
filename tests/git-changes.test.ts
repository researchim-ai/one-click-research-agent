import { it, expect } from 'vitest'
import fs from 'node:fs'
import path from 'node:path'
import os from 'node:os'
import { execFileSync } from 'node:child_process'
import { getStatus } from '../electron/git'

it('lists actual new files and preserves renamed, Unicode and arrow-containing names for the changes UI', () => {
  const workspace = fs.mkdtempSync(path.join(os.tmpdir(),'agent changes #-'))
  const git=(...args:string[])=>execFileSync('git',args,{cwd:workspace,encoding:'utf8',stdio:'pipe'})
  try {
    git('init');git('checkout','-b','feature/test.ui')
    fs.writeFileSync(path.join(workspace,'before.md'),'original')
    git('add','.');git('-c','user.name=UI Test','-c','user.email=ui-test@example.invalid','commit','-m','fixture')
    git('mv','before.md','обзор -> итог.md')
    fs.mkdirSync(path.join(workspace,'новая папка'))
    fs.writeFileSync(path.join(workspace,'новая папка','данные.csv'),'x,y\n1,2')
    fs.writeFileSync(path.join(workspace,'новая папка','result.txt'),'result')
    const status=getStatus(workspace)
    expect(status.branch).toBe('feature/test.ui')
    expect(status.files.map(f=>f.path).sort()).toEqual(['новая папка/result.txt','новая папка/данные.csv','обзор -> итог.md'].sort())
    expect(status.files.find(f=>f.path==='обзор -> итог.md')).toMatchObject({status:expect.stringContaining('R'),previousPath:'before.md'})
  } finally { fs.rmSync(workspace,{recursive:true,force:true}) }
})
