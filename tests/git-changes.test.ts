import { it, expect } from 'vitest'
import fs from 'node:fs'
import path from 'node:path'
import os from 'node:os'
import { execFileSync } from 'node:child_process'
import { getStatus, parseGitStatus } from '../electron/git'

it('lists actual new files and preserves renamed Unicode names for the changes UI', () => {
  const workspace = fs.mkdtempSync(path.join(os.tmpdir(),'agent changes #-'))
  const git=(...args:string[])=>execFileSync('git',args,{cwd:workspace,encoding:'utf8',stdio:'pipe'})
  try {
    git('init');git('checkout','-b','feature/test.ui')
    fs.writeFileSync(path.join(workspace,'before.md'),'original')
    git('add','.');git('-c','user.name=UI Test','-c','user.email=ui-test@example.invalid','commit','-m','fixture')
    const renamed = 'обзор — итог.md'
    git('mv','before.md',renamed)
    fs.mkdirSync(path.join(workspace,'новая папка'))
    fs.writeFileSync(path.join(workspace,'новая папка','данные.csv'),'x,y\n1,2')
    fs.writeFileSync(path.join(workspace,'новая папка','result.txt'),'result')
    const status=getStatus(workspace)
    expect(status.branch).toBe('feature/test.ui')
    expect(status.files.map(f=>f.path).sort()).toEqual(['новая папка/result.txt','новая папка/данные.csv',renamed].sort())
    expect(status.files.find(f=>f.path===renamed)).toMatchObject({status:expect.stringContaining('R'),previousPath:'before.md'})
  } finally { fs.rmSync(workspace,{recursive:true,force:true,maxRetries:5,retryDelay:100}) }
})

it('parses literal arrows and newlines without splitting rename paths on any host', () => {
  expect(parseGitStatus('## feature/test.ui...origin/feature/test.ui\0R  обзор -> итог.md\0старое -> имя.md\0?? новая папка/строка\n2.txt\0')).toEqual({
    isRepo:true,branch:'feature/test.ui',files:[
      {status:'R ',path:'обзор -> итог.md',previousPath:'старое -> имя.md'},
      {status:'??',path:'новая папка/строка\n2.txt'},
    ],
  })
})
