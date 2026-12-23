// Run after npm run build:engine. Each turn reloads the previous on-disk session.
import { randomBytes } from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import { createRequire } from 'node:module'
const apiUrl = process.argv[2] || 'http://127.0.0.1:18763'
fs.mkdirSync('.research',{recursive:true})
const root = fs.mkdtempSync(path.resolve('.research/dialog-'))
console.log(root)
process.env.OCA_DATA_DIR = path.join(root,'data')
const {runHeadless} = createRequire(import.meta.url)('../dist-headless/engine.cjs')
const results = []
for (const limit of (process.argv.length > 3 ? process.argv.slice(3).map(Number) : [16384,32768,131072])) {
  const workspace = path.join(root,String(limit),'files')
  fs.mkdirSync(workspace,{recursive:true})
  const project = 'Vega-'+limit
  const turns = [['Запомни на весь диалог: код проекта '+project+', порог 73, редактор Ирина. Не запускай команды, не меняй файлы. Подтверди одной строкой.', [project]]]
  for(let i=1;i<=24;i++) {
    if(i===5) turns.push(['Изменение на весь диалог: теперь порог 41 вместо прежнего. Назови новый порог.', ['41']])
    if(i===13) turns.push(['Смена редактора на весь оставшийся диалог. Теперь редактор Олег. Подтверди имя.', ['Олег']])
    const key = 'L'+randomBytes(5).toString('hex')
    const file = 'batch-'+i+'.txt'
    const rows = Array.from({length:limit>65536?460:100},(_,j)=>'reading '+j+' sensor '+(i*100+j)+' value '+(j*31%107)).join('\n')
    const data = rows+'\nКонтрольный номер: '+key
    if(i%4===0) fs.writeFileSync(path.join(workspace,file),data)
    turns.push([i%4===0?'Прочитай '+file+' и верни только контрольный номер.':'Верни только контрольный номер этого пакета.\n'+data,[key],i%4===0 ? file : undefined])
    if(i%6===0) turns.push(['Назови код проекта, актуальный порог и имя текущего редактора из нашей переписки. Одной строкой без инструментов.',[project,'41',i>13?'Олег':'Ирина']])
  }
  let sessionPath
  for(const [message,expected,file] of turns) {
    const outputDir = path.join(workspace,'..',String(results.length))
    const r = await runHeadless({apiUrl,workspace,outputDir,sessionPath,contextLimit:limit,message,timeoutMs:60000,protocol:'general',
      config:{appLanguage:'ru',generationMode:'instruct',selectedPreset:'universal',lastQuant:'4-UD-Q3_K_XL',maxIterations:7},
      approvalPolicy:()=>false})
    sessionPath = path.join(outputDir,'session.json')
    const names = r.toolCalls.map(t=>t.name)
    // tool_result events are UI previews limited to 5 KB. Validate the full
    // session receipt from this turn, including identifiers near EOF.
    const history = JSON.parse(fs.readFileSync(sessionPath,'utf8')).messages
    const recent = history.slice(history.findLastIndex(m=>m.role==='user' && m.content===message)+1)
    const received = recent.some((m,index) => m.role==='tool' && m.content?.includes(expected[0]) &&
      recent.slice(0,index).some(a=>a.tool_calls?.some(t=>t.id===m.tool_call_id && t.function.name==='read_file')))
    const ok = r.status==='completed' && expected.every(x=>r.response.includes(x)) &&
      (file ? names.length > 0 && r.toolCalls.every(t=>t.name==='read_file' && path.resolve(workspace,t.args.path||'')===path.join(workspace,file)) &&
        received : !names.length)
    const row={limit,turn:results.length,status:r.status,ms:r.elapsedMs,expected,names,ok,exact:r.response.trim()===expected[0],answer:r.response.slice(0,200)}
    results.push(row)
    console.log(JSON.stringify(row))
    fs.writeFileSync(path.join(root,'summary.json'),JSON.stringify(results,null,2))
  }
}
if(!results.length || results.some(r=>!r.ok)) process.exitCode=1
