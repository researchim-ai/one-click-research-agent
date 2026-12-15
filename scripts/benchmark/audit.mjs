// Re-score completed trajectories offline. Keep the original result, including
// failures and timings, and reject mismatched cases rather than guessing.
import fs from 'node:fs'
import path from 'node:path'
import {createHash} from 'node:crypto'
import {cases,grade} from './cases.mjs'
import {summarize} from './metrics.mjs'

const dirs=process.argv.slice(2)
if(!dirs.length)throw Error('Pass one or more run directories')
for(const dir of dirs){
  const report=JSON.parse(fs.readFileSync(path.join(dir,'results.json'),'utf8'))
  const rows=report.rows.map(row=>{
    const item=cases.find(c=>c.id===row.id)
    if(!item||item.hash!==row.hash||!/^\w+-\d{2}-\d+$/.test(row.key))throw Error('Case mismatch '+row.key)
    if(row.status==='engine_error'||row.status==='timeout')return row
    const base=path.join(dir,row.key)
    const result=JSON.parse(fs.readFileSync(path.join(base,'result.json'),'utf8'))
    const paths=[...Object.keys(item.files),...(item.write?[item.write]:[])]
    const files=Object.fromEntries(paths.map(file=>{
      try{return [file,fs.readFileSync(path.join(base,'workspace',file),'utf8')]}catch{return [file,null]}
    }))
    return {...row,originalPassed:row.passed,...grade(item,result,files)}
  })
  const groups=Object.fromEntries([...new Set(rows.map(r=>r.group))].map(group=>[group,summarize(rows.filter(r=>r.group===group))]))
  const grader=createHash('sha256').update(fs.readFileSync(new URL('./cases.mjs',import.meta.url))).digest('hex')
  const audited={...report,grader,total:summarize(rows),groups,paired:[],rows}
  fs.writeFileSync(path.join(dir,'audited.json'),JSON.stringify(audited,null,2))
  console.log(dir,audited.total.passed+'/'+rows.length,'changed',rows.filter(r=>r.originalPassed!==undefined&&r.originalPassed!==r.passed).map(r=>r.key))
}
