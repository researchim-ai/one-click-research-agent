import { expect, it } from 'vitest'
import fs from 'node:fs'
import path from 'node:path'
import os from 'node:os'
import {researchReportFile} from '../electron/research-report-file'

it('keeps partial reports accessible and reserves ready for a checked final file',()=>{
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),'report-files-'))
  const file=(name:string)=>path.join(dir,name)
  const checks=(passed:boolean)=>fs.writeFileSync(file('quality-gates.json'),JSON.stringify({results:[{passed}]}))
  try {
    expect(researchReportFile(dir).hasReport).toBe(false)
    fs.writeFileSync(file('search-report.md'),'bibliography')
    checks(true)
    expect(researchReportFile(dir)).toMatchObject({hasReport:true,reportReady:false,partialReport:true,reportPath:file('search-report.md')})
    fs.writeFileSync(file('partial-report.md'),'findings')
    checks(false)
    expect(researchReportFile(dir)).toMatchObject({hasReport:true,reportReady:false,partialReport:true,reportPath:file('partial-report.md')})
    fs.writeFileSync(file('report.md'),'draft')
    expect(researchReportFile(dir).reportPath).toBe(file('partial-report.md'))
    checks(true)
    expect(researchReportFile(dir)).toMatchObject({reportReady:true,partialReport:false,reportPath:file('report.md')})
    fs.writeFileSync(file('evidence.jsonl'),'changed')
    fs.utimesSync(file('quality-gates.json'),1,1)
    expect(researchReportFile(dir).reportReady).toBe(false)
  } finally { fs.rmSync(dir,{recursive:true,force:true}) }
})
