import fs from 'node:fs'
import { summarize } from './metrics.mjs'

const paths=process.argv.slice(2)
if(!paths.length) throw Error('Pass paths to results.json in comparison order.')
const reports=paths.map(p=>JSON.parse(fs.readFileSync(p,'utf8')))
const fmt=(n,d=1)=>Number.isFinite(n)?(n/d).toFixed(d===1?0:1):'—'
console.log('# Проверка локальных моделей\n')
console.log('| Серия | Модель | Контекст | Выполнено | Успех | Медиана, с | P95, с | Новых токенов на входе | На выходе | Повторов |')
console.log('|---|---|---:|---:|---:|---:|---:|---:|---:|---:|')
for(const [i,r] of reports.entries()){
  const m=summarize(r.rows)
  console.log('| '+[i+1,r.profile.quant,r.rows[0]?.context??r.profile.ctx,m.count+'/'+r.planned,m.passed+'/'+m.count,fmt(m.medianMs,1000),fmt(m.p95Ms,1000),fmt(m.freshTokens),fmt(m.generatedTokens),fmt(m.repeats)].join(' | ')+' |')
}
console.log('\nВремя включает неудачные попытки. Повтором считается повторный вызов с теми же аргументами, включая контрольное чтение.\n')
for(const [i,r] of reports.entries()){
  console.log('## Серия '+(i+1)+'\n')
  for(const [name,g] of Object.entries(r.groups)){
    const failed=r.rows.filter(row=>row.group===name&&!row.passed)
    console.log('- '+name+' '+g.passed+'/'+g.count+(failed.length?' · '+failed.map(f=>f.key+' ('+[f.status,...Object.entries(f.checks??{}).filter(([,v])=>!v).map(([k])=>k)].join(', ')+')').join(', '):''))
  }
  if(!i) continue
  const pairs=r.rows.flatMap(row=>{
    const ref=reports[0].rows.find(ref=>row.key===ref.key && ref.hash===row.hash)
    return ref?[[ref,row]]:[]
  })
  const wins=pairs.filter(([a,b])=>!a.passed&&b.passed),losses=pairs.filter(([a,b])=>a.passed&&!b.passed)
  const both=pairs.filter(([a,b])=>a.passed&&b.passed)
  const seconds=j=>fmt(both.reduce((s,p)=>s+p[j].elapsedMs,0),1000)
  console.log('\nОбщих задач с серией 1 — '+pairs.length+'. Исправлено '+wins.length+', ухудшилось '+losses.length+'.')
  if(both.length)console.log('Время на '+both.length+' общих успешных задачах — '+seconds(0)+' с и '+seconds(1)+' с.\n')
}
