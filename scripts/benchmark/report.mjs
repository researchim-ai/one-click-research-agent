import fs from 'node:fs'
import path from 'node:path'
import {summarize} from './metrics.mjs'

const files = process.argv.slice(2)
if (!files.length) throw Error('Pass one or more paths to audited.json or results.json')
const escape = text => String(text).replaceAll('&','&amp;').replaceAll('<','&lt;').replaceAll('>','&gt;').replaceAll('"','&quot;')
const seconds = ms => Number.isFinite(ms) ? (ms / 1000).toFixed(1) : '—'
const labels = {code:'Код',research:'Источники',documents:'Данные',experiments:'Эксперименты',recovery:'Восстановление'}
const checks = {completed:'завершение',inputs:'исходные файлы',coverage:'чтение',measurement:'измерение',verified:'проверка эксперимента',patch:'правка',answer:'ответ',recovered:'поиск файла',job:'фоновое задание'}
const runs = files.map(file => {
  const r = JSON.parse(fs.readFileSync(file, 'utf8'))
  return {...r, label:path.basename(path.dirname(path.dirname(file)))+'/'+path.basename(path.dirname(file)), total:summarize(r.rows)}
})
const groups = Object.keys(labels)
const ratio = rows => rows.length ? rows.filter(r=>r.passed).length+'/'+rows.length : '—'
const header = names => '<thead><tr>'+names.map(n=>'<th>'+escape(n)+'</th>').join('')+'</tr></thead>'
const summary = runs.map((r,i)=>{
  const cells = groups.map(group=>{
    const rows=r.rows.filter(row=>row.group===group)
    return '<td>'+ratio(rows)+'</td>'
  })
  return '<tr><td><a href="#run-'+i+'">'+escape(r.label)+'</a><small>'+escape(r.profile.quant)+' · '+escape(r.rows[0]?.context??r.profile.ctx)+'</small></td><td><b>'+ratio(r.rows)+'</b><small>'+(r.complete?'завершено':'из '+escape(r.planned))+'</small></td>'+cells.join('')+'<td>'+seconds(r.total.medianMs)+'</td><td>'+seconds(r.total.p95Ms)+'</td></tr>'
}).join('')
const sections = runs.map((r,i)=>{
  const rows = r.rows.map(row=>{
    const errors = Object.entries(row.checks??{}).filter(([,ok])=>!ok).map(([k])=>checks[k]??k)
    const result = row.passed?'Пройдено':errors.join(', ')||row.status
    return '<tr class="'+(row.passed?'pass':'fail')+'"><td>'+escape(row.key)+'</td><td>'+escape(result)+'</td><td>'+escape(row.status)+'</td><td>'+seconds(row.elapsedMs)+'</td>'+['requests','tools','repeats','freshTokens','generatedTokens'].map(k=>'<td>'+escape(row[k]??'—')+'</td>').join('')+'</tr>'
  })
  return '<section id="run-'+i+'"><h2>'+escape(r.label)+'</h2><p>'+escape(r.profile.model)+' · '+escape(r.engine?.slice(0,12)??'без хеша')+' · '+(r.grader?'повторная оценка':'исходная оценка')+'</p><div><table>'+header(['Задача','Результат','Статус','Секунды','Запросы','Вызовы','Повторы','Вход¹','Выход'])+rows.join('')+'</table></div></section>'
}).join('')
console.log(`<!doctype html><html lang="ru"><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>Проверка локального агента</title><style>
body{font:15px/1.5 system-ui,sans-serif;color:#142e38;background:#f4f6f7;margin:4vw auto;max-width:1180px;padding:0 16px}
h1,h2{letter-spacing:-.03em;margin-bottom:0}p,small{color:#516573}small{display:block}a{color:#126575}
section{margin-top:40px}div{overflow:auto;background:white;border:1px solid #dfe6e9;border-radius:12px}
table{width:100%;border-collapse:collapse;white-space:nowrap;font-variant-numeric:tabular-nums}
th,td{text-align:right;padding:10px 12px;border-bottom:1px solid #edf1f2}th{font-size:13px;background:#e6edef}
td:first-child,th:first-child,section td:nth-child(2){text-align:left}
.pass td:nth-child(2),b{color:#007354}.fail td:nth-child(2){color:#a33716;font-weight:600}
input:checked~section .pass{display:none}label{cursor:pointer}input{margin-top:24px;accent-color:#126575}
</style><h1>Проверка локального агента</h1>
<p>Пройдено заданий по группам. Время в секундах включает ошибки. Сравнивайте серии с одинаковыми задачами и условиями.</p>
<div><table>${header(['Серия','Итого',...Object.values(labels),'Медиана','P95'])}${summary}</table></div>
<p>Источники — локальные документы без сетевого поиска. ¹ Новые токены без кэша. Повторы включают контрольное чтение. Прочерк означает отсутствие данных.</p>
<input type="checkbox" id="errors"><label for="errors"> Только ошибки в деталях</label>${sections}</html>`)
