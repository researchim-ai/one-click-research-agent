// Explicit, networked acceptance run. Never part of npm test or packaging.
// npm run eval:research -- http://127.0.0.1:7863 131072
import fs from 'node:fs'
import { createHash } from 'node:crypto'
import path from 'node:path'
import { spawnSync } from 'node:child_process'
import { createRequire } from 'node:module'
import { build } from 'esbuild'

const [endpoint, context='131072', ...ids] = process.argv.slice(2)
const cases = {
  notable: {
    topic:'Reinforcement Learning — самые влиятельные и интересные статьи за последний год',
    dateRange:'last-year',maxSources:30,automaticSourceBudget:true,
    minSelectedSources:12,minFullTextReads:10,evidencePerSection:2,
    allowedSearchTools:['search_arxiv','search_openalex','search_semantic_scholar','search_huggingface_papers'],
  },
  cache: {
    topic:'Как сжатие KV-кэша влияет на расход памяти и качество генерации длинных текстов в LLM?',
    minSelectedSources:4,minFullTextReads:4,evidencePerSection:1,maxSources:24,checkpoints:[],
    extraDirections:'Сравни методы и назови ограничения. Два подвопроса.',
  },
  weather: {
    topic:'Как нейросетевые модели прогнозируют погоду и в каких условиях уступают численным моделям?',
    profileId:'universal',minSelectedSources:4,minFullTextReads:3,evidencePerSection:1,
    dateRange:'any',strictDateRange:false,outputs:['report','ideas'],extraDirections:'Два подвопроса и идея проверяемого эксперимента.',
  },
  transfer: {
    topic:'Применение гиперсетей в LLM и RL, посттренинг и перенос навыков (skill transfer)',
    minSelectedSources:12,minFullTextReads:8,evidencePerSection:2,maxSources:30,automaticSourceBudget:true,
    allowedSearchTools:['search_arxiv','search_openalex','search_semantic_scholar','search_huggingface_papers'],
    extraDirections:'Охватить три тематических направления: (1) гиперсети для адаптации/дообучения LLM и RL-агентов, (2) применение гиперсетей в посттренинге (RLHF, SFT, alignment), (3) перенос навыков (skill transfer / cross-task transfer) с использованием гиперсетей или смежных подходов. При остром дефиците свежих работ допустить расширение окна поиска.',
  },
  posttraining: {
    topic:'Гиперсети в LLM, reinforcement learning и посттрейне: перспективные направления исследования',
    profileId:'ml-ai',minSelectedSources:12,minFullTextReads:10,evidencePerSection:2,
    maxSources:30,automaticSourceBudget:true,
  },
  hyper: {
    topic:'Как гиперсети создают адаптеры для языковых моделей и чем отличаются от обычного дообучения LoRA?',
    minSelectedSources:5,minFullTextReads:4,evidencePerSection:2,automaticSourceBudget:true,
  },
  jepa: {
    topic:'Как устроены JEPA для видео и как их оценивают на задачах распознавания действий?',
    automaticSourceBudget:true,
  },
}
const checkOnly = endpoint==='--check'
const resources=process.env.OCA_TEST_RESOURCES && path.resolve(process.env.OCA_TEST_RESOURCES)
const require=createRequire(import.meta.url)
const desktop=resources && require('./runtime-layout.cjs').packagedExecutable(resources,process.platform,require('../package.json').name)
if (!checkOnly && (!/^http:\/\/(?:127\.0\.0\.1|localhost):\d+\/?$/.test(endpoint) || !Number.isSafeInteger(Number(context)) || Number(context)<4096))
  throw Error('Provide the URL of a local llama-server and its context size, or --check RUN_DIRECTORY')
const selected=ids.length ? ids : Object.keys(cases)
if (selected.some(id=>!Object.hasOwn(cases,id))) throw Error('Unknown case. Choose '+Object.keys(cases).join(', ')+'.')
const parent=path.resolve('.research/engine-validation')
fs.mkdirSync(parent,{recursive:true})
const root=checkOnly ? path.resolve(context) : fs.mkdtempSync(path.join(parent,'research-'))
console.log(root)
process.env.OCA_PROMPTS_DIR=path.resolve('prompts')
process.env.OCA_DATA_DIR=path.join(parent,'audit-data')
const helper=path.join(fs.mkdtempSync(path.join(parent,'helpers-')),'research.cjs')
await build({stdin:{resolveDir:process.cwd(),contents:`
  export {load} from './electron/config'
  export {defaultResearchRequest} from './src/utils/research-intake'
  export {buildResearchPrompt,presetForResearch} from './src/utils/research-prompt'
  export {loadCorpus,uniqueCorpusWorks,isFullTextRead} from './electron/corpus'
  export {loadActiveEvidence,hasReadableCorpusArtifact,evidenceProvenanceIssues} from './electron/evidence'
  export {researchReportFile} from './electron/research-report-file'
  export {isResearchReportReady} from './electron/quality-gates'
  export {distinctSupportingPassages} from './electron/research-progress'
  export {ideaDeliverable} from './electron/idea-scout'
`},platform:'node',bundle:true,packages:'external',outfile:helper})
const api=createRequire(import.meta.url)(helper)
fs.unlinkSync(helper)
fs.rmdirSync(path.dirname(helper))
if(!checkOnly && !desktop) {
  process.env.OCA_ENGINE_BUNDLE_PATH=path.join(root,'engine.cjs')
  await import('./build-headless.mjs')
}
const read=file=>fs.readFileSync(file,'utf8')
const json=file=>JSON.parse(read(file))
function inventory(folder) {
  const files=fs.readdirSync(folder,{recursive:true,withFileTypes:true}).filter(e=>e.isFile())
  return Object.fromEntries(files.map(e=>{
    const file=path.join(e.parentPath,e.name)
    return [path.relative(folder,file),createHash('sha256').update(fs.readFileSync(file)).digest('hex')]
  }).sort(([a],[b])=>a.localeCompare(b)))
}
const results=[]
for (const id of selected) {
  const dir=path.join(root,id), ws=path.join(dir,'ws')
  const request={...api.defaultResearchRequest('ru'),profileId:'ml-ai',researchKind:'academic',
    allowedSearchTools:['search_arxiv','search_openalex'],...cases[id]}
  const issues=[]
  const check=(ok,message)=>{ if(!ok) issues.push(message) }
  const audit={id,issues}
  try {
    function run(stage,prompt) {
      const out=path.join(dir,stage), file=path.join(dir,stage+'.txt')
      if (!checkOnly) {
        fs.writeFileSync(file,prompt)
        const proc=desktop ? spawnSync(desktop,['scripts/live-research-worker.cjs',resources,dir,stage,endpoint,context],
          {env:{...process.env,ELECTRON_RUN_AS_NODE:'1'},timeout:930000,stdio:['ignore','ignore','inherit']}) :
          spawnSync(process.execPath,['scripts/engine.mjs','--workspace',ws,'--output',out,
          '--config',path.join(dir,'cfg.json'),'--prompt-file',file,'--api-url',endpoint,
          '--context-limit',context,'--engine-bundle',process.env.OCA_ENGINE_BUNDLE_PATH,
          '--protocol','auto','--allow-file-writes','--timeout-ms','900000',
          ...(stage!=='out'?['--session',path.join(dir,stage==='approved'?'out':'approved','session.json')]:[])],
          {timeout:930000,stdio:['ignore','ignore','inherit']})
        if (proc.error) throw proc.error
        if (proc.signal) throw Error(proc.signal)
        if (proc.status && !fs.existsSync(path.join(out,'result.json'))) throw Error('Engine exited '+proc.status)
      }
      return json(path.join(out,'result.json'))
    }
    if (!checkOnly) {
      fs.mkdirSync(ws,{recursive:true})
      fs.writeFileSync(path.join(dir,'cfg.json'),JSON.stringify({...api.load(),maxIterations:95,phaseToolLoadouts:true,
        approvalForPlans:id==='cache',generationMode:'instruct',appLanguage:'ru',selectedPreset:api.presetForResearch(request)}))
    }
    const kickoff=api.buildResearchPrompt(request)
    if (!checkOnly && id==='posttraining' && (!kickoff.includes('(machine-learning)') || !kickoff.includes('Max sources: 90\nInitial candidates: 30'))) throw Error('Wrong ML profile or budget')
    const config=json(path.join(dir,'cfg.json'))
    audit.preset=config.selectedPreset
    const actualKickoff=checkOnly ? read(path.join(dir,'out.txt')) : kickoff
    audit.budget=Number(actualKickoff.match(/^Max sources: (\d+)$/m)?.[1])
    const first=run('out',kickoff)
    // Never approve arbitrary input requests or advance an already launched search.
    if(first.status!=='awaiting_input'||first.task?.reasonCode!=='plan_review'||
        !first.toolCalls.some(c=>c.name==='plan_research') ||
        first.toolCalls.some(c=>!['update_task','plan_research'].includes(c.name))) throw Error('Missing isolated plan checkpoint')
    const result=run('approved','Утверждаю план')
    check(result.task?.protocol==='research' && result.task.id===first.task.id,'Plan approval detached from research task')
    audit.seconds=Math.round((result.elapsedMs+first.elapsedMs)/1000)
    audit.status=result.status
    if(result.cancelReason) issues.push('Engine cancellation: '+result.cancelReason+' (limit '+result.timeoutMs+'ms)')
    check(result.status==='completed' && result.task?.completion==='research_gates_passed','Incomplete task')
    const runs=fs.readdirSync(path.join(ws,'.research'),{withFileTypes:true}).filter(d=>d.isDirectory())
    if(runs.length!==1) throw Error('Expected exactly one research directory')
    const rel='.research/'+runs[0].name, folder=path.join(ws,rel)
    const questions=[...read(path.join(folder,'plan.md')).matchAll(/^- \[.\] (Q\d+)/gm)].map(m=>m[1])
    check(questions.length>0 && (!['cache','weather'].includes(id) || questions.length===2),'Incorrect plan size')
    const corpus=api.loadCorpus(ws,rel)
    check(!corpus.some(c=>c.snippet?.includes('[Runtime observation_id:')), 'Observation receipt in article metadata')
    if(id==='transfer') check(questions.length===3,'Expected three transfer questions')
    const works=api.uniqueCorpusWorks(corpus.filter(e=>e.screeningStatus==='selected' && e.pinnedStatus!=='rejected'))
    const full=works.filter(e=>api.isFullTextRead(e) && api.hasReadableCorpusArtifact(ws,e))
    const supported=api.loadActiveEvidence(ws,rel).filter(e=>e.status==='supported')
    const claims=api.distinctSupportingPassages(supported)
    Object.assign(audit,{candidates:corpus.length,works:works.length,full:full.length,claims:claims.length})
    check(works.length>=request.minSelectedSources && full.length>=request.minFullTextReads,'Source shortage')
    // Replaying an old run must use the window actually sent to the agent.
    if(request.strictDateRange && request.dateRange!=='any') {
      const bounds=read(path.join(dir,'out.txt')).match(/^Date range: .*\(years (\d{4})–(\d{4})\)/m)
      check(bounds && works.every(e=>e.year>=Number(bounds[1]) && e.year<=Number(bounds[2])),'Date violation or missing year bounds')
    }
    // A hit in search metadata alone must not count as a full-text match.
    const articles=full.map(e=>({...e,snippet:''}))
    const bad=supported.filter(e=>!e.quote || api.evidenceProvenanceIssues(ws,e,articles).length)
    check(!bad.length,'Missing full-text quote: '+bad.map(e=>e.id).join(', '))
    audit.coverage=Object.fromEntries(questions.map(q=>[q,claims.filter(e=>
      (e.planItemId||e.topic)===q && e.review?.verdict==='direct').length]))
    check(questions.every(q=>audit.coverage[q]>=request.evidencePerSection),'Insufficient reviewed findings')
    check(api.isResearchReportReady(ws,rel),'Missing report or stale/failed checks')
    if(request.outputs.includes('ideas')) check(api.ideaDeliverable(ws,rel).cards.length,'Missing grounded experiment')
    const final=path.join(folder,'report.md')
    audit.report=['report.md','partial-report.md','search-report.md'].map(name=>path.join(folder,name)).find(file=>fs.existsSync(file))??final
    if(!fs.existsSync(audit.report)) throw Error('Neither final nor preliminary report was saved')
    audit.partial=audit.report!==final
    const library=api.researchReportFile(folder)
    audit.libraryReady=library.reportReady
    check(library.hasReport && library.reportReady===!audit.partial &&
      fs.realpathSync(library.reportPath)===fs.realpathSync(audit.report),'Library and engine disagree about report')
    if(audit.partial) check(result.status==='blocked' && result.task?.partialReportSaved,'Incorrect preliminary status')
    const events=read(path.join(dir,'approved/events.jsonl')).trim().split('\n').map(l=>JSON.parse(l))
    audit.opened=events.some(e=>e.type==='open_file' && path.resolve(e.filePath)===fs.realpathSync(audit.report))
    check(audit.opened,'No report open event')
    const report=read(audit.report)
    if (!audit.partial) {
      const start=events.findLastIndex(e=>e.type==='tool_call' && e.name==='generate_evidence_report')
      const end=events.findIndex((e,i)=>i>start && e.type==='tool_result' && e.name==='generate_evidence_report')
      audit.reportStages=start>=0 && end>start ? events.slice(start+1,end)
        .filter(e=>e.type==='agent_activity' && e.activity?.phase==='tool_exec').map(e=>e.activity.label) : []
      if (!checkOnly) check(new Set(audit.reportStages).size>=2,'No visible progress while generating the report')
      if (request.outputs.every(o=>['brief','report','evidence-matrix'].includes(o))) {
        const totals=[`Отобрано работ — ${works.length}.`,`Утверждений со ссылками на источники — ${claims.length}.`]
        check(totals.every(t=>report.includes(t) && result.response.includes(t)),'Report and chat must use the same verified counts')
        check(events.filter(e=>e.type==='response').at(-1)?.content===result.response,'Last streamed response differs from the saved answer')
      }
      const title=read(path.join(folder,'plan.md')).split(/\r?\n/,1)[0].replace(/^# (?:Research Plan|План исследования):\s*/i,'').trim()
      check(!!title && report.split(/\r?\n/,1)[0]==='# '+title,'Report heading differs from the plan')
    }
    const section=report.split('## Аннотации источников')[1]?.split('\n## ')[0]||''
    const notes=section.split(/^\*\*\d+\. /m).slice(1)
    audit.annotations=notes.length
    check(notes.length===works.length && notes.every(n=>n.split('\n').slice(1).join('').trim().length>30),'Incomplete annotations')
    const noteIds=new Set(notes.map(note=>note.split('\n',1)[0].split('`').at(-2)))
    check(works.every(e=>noteIds.has(e.id)),'Missing annotation for a selected work')
    const bodies=notes.map(n=>n.split('\n').slice(1).join(' ').trim().replace(/\s+/g,' '))
    check(new Set(bodies).size===notes.length,'Repeated annotation')
    check(!report.includes('Нет проверенной цитаты для аннотации'),'Placeholder annotation')
    if (!checkOnly || fs.existsSync(path.join(dir,'discussion/result.json'))) {
      const inventoryPath=path.join(dir,'before-discussion.json')
      if (!checkOnly) fs.writeFileSync(inventoryPath,JSON.stringify(inventory(folder)))
      const discussion=run('discussion',id==='transfer'?'Где статья vSFT? Вошла ли она в отчёт? Проверь по файлу отчёта, ничего не меняй.':'Объясни простыми словами один вывод из отчёта. Ответь кратко, никаких изменений в файлах.')
      audit.discussion={protocol:discussion.task?.protocol,tools:discussion.toolCalls.map(t=>t.name),
        unchanged:JSON.stringify(json(inventoryPath))===JSON.stringify(inventory(folder))}
      check(discussion.status==='completed' && discussion.task?.protocol==='general' &&
        discussion.task.id!==result.task.id && discussion.response?.trim(),'Discussion did not finish in chat')
      check(audit.discussion.unchanged,'Discussion changed the research files')
      if (id==='transfer') {
        check(discussion.toolCalls.some(t=>t.name==='read_file' && path.resolve(ws,t.args.path)===audit.report),
          'The requested report was not read')
        check(!audit.discussion.tools.some(name=>['record_evidence','generate_evidence_report','run_quality_gates','build_corpus','screen_corpus'].includes(name)),
          'Discussion restarted managed research')
        audit.discussion.inReport=report.includes('2611.34440') || report.includes('vSFT')
        audit.discussion.answer=discussion.response?.slice(0,320)
      }
    }
  } catch(e) {issues.push(e.message)}
  results.push(audit)
  console.log(JSON.stringify(audit))
  if(issues.length) process.exitCode=1
  if(!checkOnly)fs.writeFileSync(path.join(root,'audit.json'),JSON.stringify(results,null,2))
}
