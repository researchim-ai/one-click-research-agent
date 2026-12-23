import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import * as fs from 'fs'
import * as os from 'os'
import * as path from 'path'
import { executeTool, executeToolAsync } from '../electron/tools'
import { loadCorpus } from '../electron/corpus'
import { ensureResearchRunSpec } from '../electron/research-workflow'
import { getSourceTracker } from '../electron/sources'

let ws: string
const OUT = '.research/run'

function writeCorpus(entries: any[]) {
  const run = path.join(ws, OUT)
  fs.mkdirSync(run, { recursive: true })
  fs.writeFileSync(path.join(run, 'corpus.jsonl'), entries.map((e) => JSON.stringify(e)).join('\n') + '\n')
}

function corpusEntry(over: Record<string, any>) {
  return {
    id: 'item1',
    title: 'Paper under test',
    url: 'https://example.invalid/paper',
    tier: 'primary',
    screeningStatus: 'selected',
    readPriority: 'high',
    status: 'candidate',
    readStatus: 'not_read',
    score: 50,
    tags: [],
    addedAt: 0,
    updatedAt: 0,
    subQuestions: [],
    ...over,
  }
}

beforeEach(() => {
  ws = fs.mkdtempSync(path.join(os.tmpdir(), 'corpus-tools-'))
})

afterEach(() => {
  fs.rmSync(ws, { recursive: true, force: true })
})

describe('build_corpus auto-screens against the saved screening contract', () => {
  it('leaves no unscreened raw backlog once a screen contract exists', () => {
    // Simulate: the model already screened once, so the contract is stored on the spec.
    const sessionId = `sess_${Date.now()}`
    ensureResearchRunSpec(ws, OUT, {
      topic: 'reinforcement learning for LLM',
      screenParams: { question: 'reinforcement learning LLM', subQuestions: [], researchKind: 'academic' },
    })

    // Fresh sources gathered by a later search wave: on-topic + clearly off-topic.
    getSourceTracker(sessionId).addMany([
      { title: 'Reinforcement Learning for LLM alignment with RLHF and DPO', url: 'https://arxiv.org/abs/2401.00001', tier: 'primary' },
      { title: 'Reinforcement Learning for LLM reasoning via GRPO', url: 'https://arxiv.org/abs/2401.00002', tier: 'primary' },
      { title: 'Primordial Black Holes in a Radiation-Dominated Universe', url: 'https://arxiv.org/abs/2401.00003', tier: 'primary' },
    ] as any)

    const result = executeTool('build_corpus', { session_id: sessionId, output_dir: OUT }, ws)
    expect(result).toContain('Auto-screened')

    const corpus = loadCorpus(ws, OUT)
    // The whole point: nothing is left in the unscreened `raw` limbo.
    expect(corpus.filter((e) => !e.screeningStatus || e.screeningStatus === 'raw')).toHaveLength(0)
    // On-topic gets selected; the astrophysics paper is rejected, not silently selected.
    expect(corpus.filter((e) => e.screeningStatus === 'selected').length).toBeGreaterThanOrEqual(1)
    expect(corpus.some((e) => /Primordial Black Holes/.test(e.title) && e.screeningStatus === 'rejected')).toBe(true)
  })

  it('leaves items raw before any screening contract exists (first build)', () => {
    const sessionId = `sess_${Date.now()}_2`
    ensureResearchRunSpec(ws, OUT, { topic: 'reinforcement learning for LLM' })
    getSourceTracker(sessionId).addMany([
      { title: 'Reinforcement Learning for LLM alignment', url: 'https://arxiv.org/abs/2402.00001', tier: 'primary' },
    ] as any)

    const result = executeTool('build_corpus', { session_id: sessionId, output_dir: OUT }, ws)
    expect(result).not.toContain('Auto-screened')
    const corpus = loadCorpus(ws, OUT)
    expect(corpus.every((e) => !e.screeningStatus || e.screeningStatus === 'raw')).toBe(true)
  })
})

describe('read_corpus_item', () => {
  it('does not refetch an item already marked read', async () => {
    fs.mkdirSync(path.join(ws, OUT, 'fulltext'), { recursive: true })
    fs.writeFileSync(path.join(ws, OUT, 'fulltext/item1.md'), 'Real downloaded full-text fixture.')
    writeCorpus([corpusEntry({
      readStatus: 'read',
      status: 'read',
      localPath: '.research/run/fulltext/item1.md',
    })])

    const result = await executeToolAsync('read_corpus_item', { id: 'item1', output_dir: OUT }, ws)

    expect(result).toContain('No-op')
    expect(result).toContain('already marked read')
  })

  it('does not retry a failed item with a non-retriable HTTP error', async () => {
    writeCorpus([corpusEntry({
      readStatus: 'failed',
      readReason: 'Error: fetch_url failed - HTTP403',
    })])

    const result = await executeToolAsync('read_corpus_item', { id: 'item1', output_dir: OUT }, ws)

    expect(result).toContain('Error:')
    expect(result).toContain('already failed')
    expect(result).toContain('Do not retry')
  })

  it('reconciles a rebuild mismatch (status=read but readStatus=not_read) instead of looping', async () => {
    const localPath = path.join(ws, OUT, 'fulltext', 'item1.html')
    fs.mkdirSync(path.dirname(localPath), { recursive: true })
    fs.writeFileSync(localPath, '<html>already downloaded</html>')
    // After a corpus rebuild the read state can desync: status says read while
    // readStatus was reset. The existing full-text file should let us reconcile.
    writeCorpus([corpusEntry({ status: 'read', readStatus: 'not_read', localPath })])

    const result = await executeToolAsync('read_corpus_item', { id: 'item1', output_dir: OUT }, ws)

    expect(result).toContain('Reconciled corpus item1')
    expect(result).not.toContain('No-op')

    // full_text_status must now agree that the item is read (no more loop).
    const status = executeTool('full_text_status', { output_dir: OUT }, ws)
    expect(status).toContain('1/1 selected read')
  })
})

describe('workspace boundaries and report gate freshness', () => {
  it('rejects a sibling directory sharing the workspace name prefix', () => {
    const sibling = ws + '-outside'
    fs.mkdirSync(sibling)
    try {
      const target = path.join(sibling, 'escaped.txt')
      expect(executeTool('write_file', { path: target, content: 'escape' }, ws)).toContain('Access denied')
      expect(fs.existsSync(target)).toBe(false)
    } finally { fs.rmSync(sibling, { recursive: true, force: true }) }
  })

  it('rejects writes through a symlink outside the workspace', () => {
    const outside = fs.mkdtempSync(path.join(os.tmpdir(), 'outside-workspace-'))
    try {
      fs.symlinkSync(outside, path.join(ws, 'linked'), process.platform === 'win32' ? 'junction' : 'dir')
      expect(executeTool('write_file', { path: 'linked/escaped.txt', content: 'escape' }, ws)).toContain('Access denied')
      expect(fs.existsSync(path.join(outside, 'escaped.txt'))).toBe(false)
    } finally { fs.rmSync(outside, { recursive: true, force: true }) }
  })

  it('requires gates to be rerun after evidence changes before generating a report', () => {
    const run = path.join(ws, OUT)
    fs.mkdirSync(run, { recursive: true })
    const gates = path.join(run, 'quality-gates.json')
    fs.writeFileSync(gates, JSON.stringify({ results: [{ gate: 'claim_support', passed: true, blockers: [], warnings: [] }] }))
    fs.utimesSync(gates, new Date(1000), new Date(1000))
    fs.writeFileSync(path.join(run, 'evidence.jsonl'), '')
    expect(executeTool('generate_evidence_report', { title: 'Test', output_dir: OUT }, ws)).toContain('stale')
    expect(fs.existsSync(path.join(run, 'report.md'))).toBe(false)
  })
})
it.each([38,48].flatMap(initial=>[38,48,88].map(score=>({initial,score}))))('reassesses pending review $initial with new full text, preserving the threshold at $score',async ({initial,score})=>{
  const {semanticQueryKey}=await import('../electron/corpus')
  const {createHash}=await import('node:crypto'),{renderPrompt}=await import('../electron/prompts')
  const semanticPromptHash=createHash('sha256').update(renderPrompt('screening.semantic')).digest('hex')
  const question='Reinforcement Learning',key=semanticQueryKey(question,[])
  const candidate=corpusEntry({id:'review',title:'Reinforcement Learning for Network Science: A Comprehensive Survey',publicationType:'survey',snippet:'A survey of applications to networks.',screeningStatus:'needs_review',semanticRelevanceScore:initial,semanticOnTopic:true,semanticQueryKey:key,semanticPromptHash,year:2026})
  const other=corpusEntry({id:'other',title:'Other observed source',semanticRelevanceScore:70,semanticQueryKey:key,semanticPromptHash})
  writeCorpus([candidate,other]);let requests=0
  vi.stubEnv('VITEST','')
  vi.stubGlobal('fetch',async(url:any,options:any)=>{
    expect(String(url)).toContain('screening-fixture.invalid');requests++
    expect(options.body).toContain('FULL_TEXT_REASSESSMENT_NONCE')
    return Response.json({choices:[{message:{content:JSON.stringify({scores:[{id:'review',score,on_topic:true,covers:[]},{id:'other',score:0,on_topic:false,covers:[]}]})}}]})
  })
  try{
    const args={question,output_dir:OUT,min_selected:1,max_selected:10,research_kind:'academic'}
    await executeToolAsync('screen_corpus',args,ws,{apiUrl:'http://screening-fixture.invalid'})
    expect(requests).toBe(0)
    fs.writeFileSync(path.join(ws,OUT,'review.md'),'FULL_TEXT_REASSESSMENT_NONCE\nThis paper surveys reinforcement learning methods and their applications to network science.')
    writeCorpus([{...candidate,readStatus:'read',status:'read',localPath:`${OUT}/review.md`},other])
    await executeToolAsync('screen_corpus',args,ws,{apiUrl:'http://screening-fixture.invalid'})
    expect(requests).toBe(1)
    const rows=loadCorpus(ws,OUT)
    expect(rows.find(e=>e.id==='review')?.semanticRelevanceScore).toBe(score)
    expect(rows.find(e=>e.id==='review')?.screeningStatus).toBe(score>=50?'selected':'needs_review')
    expect(rows.find(e=>e.id==='other')?.semanticRelevanceScore).toBe(70)
    await executeToolAsync('screen_corpus',args,ws,{apiUrl:'http://screening-fixture.invalid'})
    expect(requests).toBe(1)
  }finally{vi.unstubAllEnvs();vi.unstubAllGlobals()}
})

it.each(['sync','async'])('keeps strict kickoff dates and selection cap when %s screening omits or widens them', async mode => {
  const { managedKickoffScreenParams } = await import('../electron/research-resume')
  const kickoff=`# Start managed research run\nDate range: 2026-11-06..2026-12-06 (years 2026–2026)\nStrict date range: yes\nResearch artifact directory: ${OUT}\n- screen_corpus: \`min_selected: 1\`, \`max_selected: 2\`.`
  const policy=managedKickoffScreenParams(kickoff,OUT)!
  expect(policy).toEqual({fromDate:'2026-11-06',toDate:'2026-12-06',strictDateRange:true,maxSelected:2})
  expect(managedKickoffScreenParams('[Runtime observations]\n'+kickoff,OUT)).toBeNull()
  ensureResearchRunSpec(ws,OUT,{requestedScreenParams:policy})
  writeCorpus([
    corpusEntry({id:'old',title:'Reinforcement learning policy optimization survey',date:'2026-01-01',year:2026}),
    ...['new1','new2','new3'].map(id=>corpusEntry({id,url:`https://example.invalid/${id}`,title:'Reinforcement learning policy optimization',date:'2026-11-28',year:2026})),
  ])
  const run = mode==='async' ? executeToolAsync : executeTool
  for(const args of [{},{from_date:'2026-01-01',to_date:'2026-12-31',strict_date_range:false,max_selected:100}]) {
    await run('screen_corpus',{question:'reinforcement learning policy optimization',output_dir:OUT,...args},ws)
    const selected=loadCorpus(ws,OUT).filter(e=>e.screeningStatus==='selected')
    expect(selected.some(e=>e.id==='old')).toBe(false)
    expect(selected.length).toBeGreaterThan(0)
    expect(selected.length).toBeLessThanOrEqual(2)
    expect(ensureResearchRunSpec(ws,OUT).screenParams).toMatchObject(policy)
  }
})

it('reassesses legacy semantic decisions when the effective screening prompt has changed and caches the new version',async()=>{
  const {semanticQueryKey}=await import('../electron/corpus')
  writeCorpus([corpusEntry({id:'review',title:'A survey of a related research field',semanticQueryKey:semanticQueryKey('Broad field',[]),semanticRelevanceScore:22,semanticOnTopic:false,semanticPromptHash:'old-prompt'})])
  vi.stubEnv('VITEST','');let requests=0
  vi.stubGlobal('fetch',async()=>{requests++;return Response.json({choices:[{message:{content:JSON.stringify({scores:[{id:'review',score:80,on_topic:true,covers:[]}]})}}]})})
  try {
    const args={question:'Broad field',output_dir:OUT}
    await executeToolAsync('screen_corpus',args,ws,{apiUrl:'http://screening-fixture.invalid'})
    expect(requests).toBe(1);expect(loadCorpus(ws,OUT)[0].semanticRelevanceScore).toBe(80)
    expect(loadCorpus(ws,OUT)[0].semanticPromptHash).not.toBe('old-prompt')
    await executeToolAsync('screen_corpus',args,ws,{apiUrl:'http://screening-fixture.invalid'})
    expect(requests).toBe(1)
  }finally{vi.unstubAllEnvs();vi.unstubAllGlobals()}
})

it('keeps a non-retriable failure after queueing and rebuilding the corpus',async()=>{
 writeCorpus([corpusEntry({readStatus:'failed',readReason:'Error: fetch_url failed - HTTP403'})])
 const sessionId='failed-requeue-'+ws
 getSourceTracker(sessionId).add({title:'Paper under test',url:'https://example.invalid/paper',sourceTool:'search_web'})
 for(const tool of ['queue_full_text','build_corpus']){
  executeTool(tool,{output_dir:OUT,queue_full_text:true,session_id:sessionId},ws)
  expect(loadCorpus(ws,OUT)[0].readStatus).toBe('failed')
  expect(await executeToolAsync('read_corpus_item',{id:'item1',output_dir:OUT},ws)).toContain('already failed')
 }
})

it('respects the plain-text screening cap in the live research harness',async()=>{
  const { managedKickoffScreenParams } = await import('../electron/research-resume')
  const kickoff = '# Start managed research run\nResearch artifact directory: '+OUT+'\nscreen_corpus: min_selected 4, max_selected 6, research_kind \'academic\'.'
  expect(managedKickoffScreenParams(kickoff,OUT)?.maxSelected).toBe(6)
})

it('excludes publisher cards, bot challenges and abstracts from full-text counts on resume',async()=>{
  const {nonArticlePage, fullTextStatus, isFullTextRead}=await import('../electron/corpus')
  const fixtures=[
    "Title: Making sure you're not a bot!\nURL: https://ojs.aaai.org/index.php/AAAI/article/view/29728",
    '[cached]\nTitle: BERGEN\nURL: https://aclanthology.org/2024.findings-emnlp.449/\n\n---\n\n##### Abstract\n\nAnthology ID: 123',
    'Title: SCITEPRESS\nURL: https://www.scitepress.org/Link.aspx?doi=10.5220/0013065700003838\n\n---\n\nPaper citation in several formats:',
    'Title: Full study on detection\nURL: https://arxiv.org/html/2407.11005\n\n---\n\nAbstract\nMaking sure you are human',
    'Title: Abstract only\nURL: https://example.org',
  ]
  fs.mkdirSync(path.join(ws,OUT),{recursive:true})
  writeCorpus(fixtures.map((header,i)=>{
    const localPath=OUT+'/'+i+'.md'
    const text=header+'\n\n---\n\n'+'sample text '.repeat(100)
    expect(Boolean(nonArticlePage(text))).toBe(i<3)
    fs.writeFileSync(path.join(ws,localPath),text)
    return corpusEntry({id:String(i),localPath,readStatus:'read',status:'read',textKind:i===4?'abstract':'fulltext',publicationType:'review'})
  }))
  const rows=loadCorpus(ws,OUT)
  expect(rows.filter(isFullTextRead).map(r=>r.id)).toEqual(['3'])
  expect(rows.slice(0,3).every(r=>!r.localPath && r.readStatus==='failed')).toBe(true)
  expect(fullTextStatus(ws,OUT)).toContain('1/5 selected read; 3 failed; high-priority 1/5 read')
})
it('rejects a references-only publisher page and a PDF store listing, including when cached',async()=>{
 const {nonArticlePage}=await import('../electron/corpus')
 const ref='Title: Study\nURL: https://link.springer.com/chapter/10.1/test\n\n---\n\n## References\n\n1. Other paper'
 expect(nonArticlePage(ref.replace('## References','A. Prutianova and A. Bogdanova—Equal contributions.\n\n## References'))).toBe('metadata')
 const shop='Title: Study\nURL: https://www.proceedings.com/123.html\n\n---\n\n* **Format:** PDF Paper Download'
 const paper=ref.replace('## References','## Methods\n\nWe measured results.\n\n## References')
 fs.mkdirSync(path.join(ws,OUT),{recursive:true})
 writeCorpus([ref,shop,paper].map((text,i)=>{
  const localPath=OUT+'/article'+i+'.md'
  expect(nonArticlePage(text)).toBe(i===2?null:'metadata')
  fs.writeFileSync(path.join(ws,localPath),text)
  return corpusEntry({id:String(i),localPath,readStatus:'read',status:'read'})
 }))
 expect(loadCorpus(ws,OUT).map(e=>e.readStatus)).toEqual(['failed','failed','read'])
})

it('repairs one claim when the model serializes corpus IDs into a JSON string and still rejects unknown IDs',async()=>{
 const {loadEvidence}=await import('../electron/evidence')
 const quote='The study measured the retrieval and generation stages independently.'
 writeCorpus([corpusEntry({id:'f1aa28bca9',localPath:'source.md',readStatus:'read',status:'read'})])
 fs.writeFileSync(path.join(ws,'source.md'),quote)
 const args={output_dir:OUT,claim:'Measured independently',corpus_ids:'f1aa28bca9',quote:'Not in source',plan_item_id:'Q2'}
 executeTool('record_evidence',args,ws)
 const id=loadEvidence(ws,OUT)[0].id
 const update=(ids:string)=>executeTool('record_evidence',{...args,claim_id:id,corpus_ids:ids,quote},ws)
 expect(update('["f1aa28bca9"]')).toContain('supported, confidence')
 expect(loadEvidence(ws,OUT)).toMatchObject([{id,corpusIds:['f1aa28bca9'],status:'supported'}])
 expect(update('["unknown"]')).toContain('Unknown corpus IDs')
 expect(update('[broken')).toContain('Unknown corpus IDs')
})
it('distinguishes a performance claim from an actual survey',async()=>{
 const {sourceToCorpusEntry,isReviewLike}=await import('../electron/corpus')
 const entry=sourceToCorpusEntry({title:'Benchmarking retrieval',snippet:'We achieved state-of-the-art performance.',sourceTool:'search_openalex',url:'https://example.org/study'})
 expect(isReviewLike(entry)).toBe(false)
 expect(isReviewLike({...entry,title:'A systematic review of retrieval methods'})).toBe(true)
})

it('uses arXiv HTML from OpenAlex before the DOI, preserving the publisher citation', async()=>{
  const url='https://doi.org/10.1016/j.neunet.2025.107856'
  writeCorpus([corpusEntry({url,openAccessUrl:'https://arxiv.org/pdf/2409.16694'})])
  const cache=await import('../electron/search-cache')
  const get=vi.spyOn(cache,'get').mockReturnValue(null)
  const set=vi.spyOn(cache,'set').mockImplementation(()=>{})
  const mod=await import('../electron/url-fetch')
  const fetch=vi.spyOn(mod,'fetchUrl').mockImplementation((target)=>{
    const content='A study of inference results. '.repeat(200)
    return {title:'Survey',url:target,finalUrl:target,length:content.length,content,contentType:'text/html',readable:true} as any
  })
  try {
    const result=await executeToolAsync('read_corpus_item',{id:'item1',output_dir:OUT},ws)
    expect(result).toContain('Read arXiv 2409.16694')
    expect(fetch.mock.calls.map(args=>args[0])).toEqual(['https://arxiv.org/html/2409.16694'])
    expect(loadCorpus(ws,OUT)[0]).toMatchObject({url,readStatus:'read'})
  } finally { fetch.mockRestore(); get.mockRestore(); set.mockRestore() }
})

it('keeps strict year presets for engine-generated screening without any model date arguments',async()=>{
 const {managedKickoffScreenParams}=await import('../electron/research-resume')
 const kickoff=`# Start managed research run\nDate range: last-2-years (years 2024–2026)\nStrict date range: yes\nResearch artifact directory: ${OUT}\nMinimum selected sources: 1`
 const policy=managedKickoffScreenParams(kickoff,OUT)!
 expect(policy).toMatchObject({fromDate:'2024-01-01',toDate:'2026-12-31',strictDateRange:true})
 ensureResearchRunSpec(ws,OUT,{requestedScreenParams:policy})
 writeCorpus([2023,2025,undefined].map((year,i)=>corpusEntry({id:'s'+i,title:'Reinforcement learning policy optimization survey',url:'https://example.invalid/'+i,date:undefined,year})))
 await executeToolAsync('screen_corpus',{question:'reinforcement learning policy optimization',output_dir:OUT},ws)
 expect(loadCorpus(ws,OUT).filter(e=>e.screeningStatus==='selected').map(e=>e.id)).toEqual(['s1'])
})

it('does not count a bibliography excerpt in web search as proof that the paper is a survey',async()=>{
 const {sourceToCorpusEntry,isReviewLike}=await import('../electron/corpus')
 const entry=sourceToCorpusEntry({title:'Malware-JEPA: A Joint-Embedding Predictive Architecture',snippet:'[14] Malware Detection with Artificial Intelligence: A Systematic Literature Review. ACM Computing Surveys 2024',sourceTool:'search_web',url:'https://example.org/study'})
 expect(isReviewLike({...entry,publicationType:'review'})).toBe(false)
 expect(isReviewLike({...entry,title:'A Survey of JEPA Methods'})).toBe(true)
})

it('separates observational surveys from literature reviews even with cached labels',async()=>{
 const {sourceToCorpusEntry,isReviewLike}=await import('../electron/corpus')
 const entry=sourceToCorpusEntry({title:'JEPA for astronomy: multi-survey spectral alignment',snippet:'Aligning spectra from survey data.',sourceTool:'search_arxiv',url:'https://example.org/stars'})
 expect(entry.publicationType).not.toBe('survey')
 expect(isReviewLike({...entry,publicationType:'survey'})).toBe(false)
 expect(isReviewLike({...entry,title:'A systematic review of multi-survey alignment methods'})).toBe(true)
})

it('reclassifies an expanded-abstract repository card on resume without rejecting the thesis',async()=>{
  const {nonArticlePage,isFullTextRead}=await import('../electron/corpus')
  const header='Title: Robotics thesis\nURL: https://ora.ox.ac.uk/objects/uuid:example\nLength: 1282 chars\n\n---\n\n'
  const card='Abstract:\n\n'+('Multitask robotics '.repeat(60))+'...\n\n[Expand abstract](#)\n\n### Authors\n\nAwarding institution:\n\nOxford\n\nDeposit date:\n'
  expect(nonArticlePage(header+card)).toBe('metadata')
  expect(nonArticlePage(header+'Abstract:\n\nSummary\n### Authors\n\n## Methods\n'+card)).toBe(null)
  const localPath=OUT+'/record.md'
  writeCorpus([corpusEntry({localPath,readStatus:'read',status:'read',textKind:'fulltext'})])
  fs.writeFileSync(path.join(ws,localPath),'[cached]\n'+header+card)
  expect(loadCorpus(ws,OUT).filter(isFullTextRead)).toHaveLength(0)
})

it('generates the automatic heading from the approved plan and dates it by the local calendar',async()=>{
  const {writeQualityGateSnapshot}=await import('../electron/quality-gates')
  const dir='.research/2026-12-23_01-00-00_ppimehehie-gipepcetey-b-llm-i-rl-pocttpehihg'
  ensureResearchRunSpec(ws,dir,{state:'GATES_PASSED'})
  const title='Гиперсети в LLM'
  fs.writeFileSync(path.join(ws,dir,'plan.md'),'# Research Plan: '+title+'\n- [ ] Q1. Test')
  writeQualityGateSnapshot(ws,dir,[{gate:'claim_support',passed:true,blockers:[],warnings:[]}])
  vi.useFakeTimers({toFake:['Date']})
  try {
    vi.setSystemTime(new Date(2026,11,23,0,10))
    executeTool('generate_evidence_report',{output_dir:dir,report_language:'ru'},ws)
    expect(fs.readFileSync(path.join(ws,dir,'report.md'),'utf8')).toMatch(/^# Гиперсети в LLM\n\n\*Сгенерировано: 2026-12-23\*/)
  } finally {vi.useRealTimers()}
})
