import { describe, it, expect, beforeEach, afterEach } from 'vitest'
import * as fs from 'fs'
import * as os from 'os'
import * as path from 'path'
import { composeSynthesisReport } from '../electron/tools'
import { ensureResearchRunSpec } from '../electron/research-workflow'

let ws: string
const OUT = '.research/2026-01-01_00-00-00_topic'

function makeEntry(i: number, score: number) {
  const id = `id${String(i).padStart(2, '0')}`
  return {
    id,
    title: `Paper ${i} on reinforcement learning`,
    url: `https://arxiv.org/abs/2501.${1000 + i}`,
    tier: 'primary',
    screeningStatus: 'selected',
    readStatus: 'read',
    status: 'read',
    score,
    year: 2025,
    tags: [],
    addedAt: 0,
    updatedAt: 0,
  }
}

beforeEach(() => {
  ws = fs.mkdtempSync(path.join(os.tmpdir(), 'report-topn-'))
  fs.mkdirSync(path.join(ws, OUT), { recursive: true })
})

afterEach(() => {
  fs.rmSync(ws, { recursive: true, force: true })
})

describe('composeSynthesisReport report-source limit', () => {
  it('distinguishes indexed counts from missing metadata without treating them as article evidence',()=>{
    const works=[{...makeEntry(1,90),citationIndex:'OpenAlex',citationCount:0},makeEntry(2,80)]
    fs.writeFileSync(path.join(ws,OUT,'corpus.jsonl'),works.map(w=>JSON.stringify(w)).join('\n'))
    const report=composeSynthesisReport(ws,'Test',OUT,true)
    expect(report).toContain('Число цитирований известно для 1 из 2 работ')
    expect(report.match(/OpenAlex · цитирований в выдаче — 0/g)).toHaveLength(1)
    expect(report).toContain('Утверждений со ссылками на источники — 0')
  })
  it('fills top N with distinct papers across preprint and conference DOIs', () => {
    const paper = { ...makeEntry(1, 100), title: 'Ragas: Automated Evaluation', authors: 'A. One, B. Two', doi: '10.48550/arxiv.2501.1001' }
    const published = { ...paper, id: 'conference', title: 'RAGAs: Automated Evaluation', url: 'https://doi.org/10.18653/v1/demo.16', doi: '10.18653/v1/demo.16', score: 90 }
    const other = { ...makeEntry(3, 80), title: paper.title, authors: 'C. Three' }
    fs.writeFileSync(path.join(ws, OUT, 'corpus.jsonl'), [paper, published, other].map(e => JSON.stringify(e)).join('\n'))
    ensureResearchRunSpec(ws, OUT, { thresholds: { minSelected: 2 } })
    const report = composeSynthesisReport(ws, 'Test', OUT, true)
    expect(report).toContain('id01')
    expect(report).toContain('id03')
    expect(report).not.toContain(published.url)
    expect(report).toContain('Отобрано работ — 2. Прочитано полных текстов — 2')
    expect(composeSynthesisReport(ws, 'Test', OUT, false)).toContain('from 2 read full-text sources and 2 selected')
  })

  it('keeps research limitations readable while leaving internal check names to the appendix', () => {
    ensureResearchRunSpec(ws, OUT, { downgradedGates: ['full_text_coverage'], thresholds: { minSelected: 3 } })
    const report = composeSynthesisReport(ws, 'Test', OUT, true)
    expect(report).toContain('Прочитанные полные тексты')
    expect(report).toContain('evidence-report.md')
    expect(report).toContain('Отобрано 0 источников из целевых 3')
    expect(report).not.toContain('full_text_coverage')
  })

  it('presents only the top-N most relevant sources when a count is set', () => {
    // 10 read+selected sources with ascending score: id10 has the highest score.
    const entries = Array.from({ length: 10 }, (_, k) => makeEntry(k + 1, (k + 1) * 10))
    fs.writeFileSync(path.join(ws, OUT, 'corpus.jsonl'), entries.map((e) => JSON.stringify(e)).join('\n') + '\n')
    ensureResearchRunSpec(ws, OUT, { thresholds: { minSelected: 3, reportSourceCount: 3 } })

    const report = composeSynthesisReport(ws, 'Test', OUT, true)

    // The 3 highest-scoring ids must appear; the lower-scoring ones must not.
    expect(report).toContain('id10')
    expect(report).toContain('id09')
    expect(report).toContain('id08')
    expect(report).not.toContain('id01')
    expect(report).not.toContain('id05')
  })

  it('uses a cached in-language summary for a presented source', () => {
    const e = { ...makeEntry(1, 100), summary: 'Это закэшированная русская выжимка по статье.', summaryLang: 'ru' }
    fs.writeFileSync(path.join(ws, OUT, 'corpus.jsonl'), JSON.stringify(e) + '\n')
    ensureResearchRunSpec(ws, OUT, { thresholds: { minSelected: 1 } })

    const report = composeSynthesisReport(ws, 'Test', OUT, true)
    expect(report).toContain('Это закэшированная русская выжимка по статье.')
    expect(report).toContain('## Аннотации источников')
  })

  it('shows all read sources when no count is set', () => {
    const entries = Array.from({ length: 5 }, (_, k) => makeEntry(k + 1, (k + 1) * 10))
    fs.writeFileSync(path.join(ws, OUT, 'corpus.jsonl'), entries.map((e) => JSON.stringify(e)).join('\n') + '\n')
    ensureResearchRunSpec(ws, OUT, {})

    const report = composeSynthesisReport(ws, 'Test', OUT, true)
    for (let i = 1; i <= 5; i++) expect(report).toContain(`id0${i}`)
  })
})

it('never synthesizes findings from a rejected source while preserving its raw evidence record',async()=>{
 const {loadEvidence,loadActiveEvidence}=await import('../electron/evidence')
 const good=makeEntry(1,90),bad={...makeEntry(2,100),screeningStatus:'rejected',pinnedStatus:'rejected',status:'rejected',readStatus:'failed'}
 fs.writeFileSync(path.join(ws,OUT,'corpus.jsonl'),[good,bad].map(e=>JSON.stringify(e)).join('\n'))
 const rows=[{id:'C-good',claim:'ACTIVE_OBSERVED_FINDING',corpusIds:[good.id],sourceIdxs:[],status:'supported',support:'supports',confidence:'high',createdAt:1},{id:'C-bad',claim:'DO_NOT_SYNTHESIZE_ARCHIVED_FINDING',corpusIds:[bad.id],sourceIdxs:[],status:'supported',support:'supports',confidence:'high',createdAt:1}]
 fs.writeFileSync(path.join(ws,OUT,'evidence.jsonl'),rows.map(e=>JSON.stringify(e)).join('\n'))
 const report=composeSynthesisReport(ws,'Observed topic',OUT,false)
 expect(report).toContain('ACTIVE_OBSERVED_FINDING');expect(report).not.toContain('DO_NOT_SYNTHESIZE_ARCHIVED_FINDING')
 expect(loadEvidence(ws,OUT)).toHaveLength(2);expect(loadActiveEvidence(ws,OUT)).toHaveLength(1)
})

it('counts distinct works before truncation and labels single-work questions in the report',()=>{
  const base={...makeEntry(1,90),authors:'A. Author'}
  const alias={...base,id:'alias',doi:'10.1000/journal',url:'https://doi.org/10.1000/journal'}
  const second=makeEntry(2,85)
  fs.writeFileSync(path.join(ws,OUT,'plan.md'),'# Plan\n- [ ] Q1. First?\n- [ ] Q2. Second?')
  fs.writeFileSync(path.join(ws,OUT,'corpus.jsonl'),[base,alias,second].map(c=>JSON.stringify(c)).join('\n'))
  const rows=[base,alias,base,base,base,base,base,second].map((c,i)=>({
    id:'C-'+i,planItemId:i<2?'Q1':'Q2',claim:'Specific finding '+i,corpusIds:[c.id],sourceIdxs:[],
    status:'supported',support:'supports',confidence:'high',quote:'Observed finding '+i+'.',evidenceType:'primary_result',createdAt:i+1}))
  fs.writeFileSync(path.join(ws,OUT,'evidence.jsonl'),rows.map(c=>JSON.stringify(c)).join('\n'))
  const report=composeSynthesisReport(ws,'Test',OUT,false)
  expect(report).toContain('2 claims · 1 distinct work')
  expect(report).toContain('6 claims · 2 distinct works')
  expect(report).toContain('Single-work sections — Q1.')
  expect(report.split('## Q2.')[1].split('## ')[0]).toContain('Specific finding 7')
  expect(report).not.toContain('Strength: strong')
  expect(composeSynthesisReport(ws,'Тест',OUT,true)).toContain('Только одна работа на каждый из разделов Q1.')
})

it('deduplicates reordered conference records with the same long abstract and title', async () => {
  const {uniqueCorpusWorks} = await import('../electron/corpus')
  const a = {...makeEntry(1,90), authors:'A, B', snippet:'identical scientific abstract '.repeat(8)}
  const b = {...a, id:'other', url:'https://example.org/conference', authors:'Conference, B, A'}
  expect(uniqueCorpusWorks([a,b] as any)).toHaveLength(1)
  expect(uniqueCorpusWorks([a,{...b,snippet:'different abstract'}] as any)).toHaveLength(2)
})

it('publishes only traceable individual findings when another quote fails and leaves the final report untouched', async () => {
  const {savePartialResearchReport} = await import('../electron/tools')
  const {writeQualityGateSnapshot,isResearchReportReady} = await import('../electron/quality-gates')
  const dir=path.join(ws,OUT)
  ensureResearchRunSpec(ws,OUT,{thresholds:{minSelected:12,minFullTextReads:10}})
  const quote='This is an observed finding from the study with enough words to verify the passage.'
  fs.writeFileSync(path.join(dir,'paper.md'),quote)
  fs.writeFileSync(path.join(dir,'corpus.jsonl'),JSON.stringify({...makeEntry(1,99),localPath:OUT+'/paper.md',summary:'Stale rejected statement',summaryLang:'ru'}))
  fs.writeFileSync(path.join(dir,'report.md'),'previous')
  const row={id:'a',claim:'Observed finding',planItemId:'Q1',sourceIdxs:[],support:'supports',status:'supported',quote,corpusIds:['id01']}
  fs.writeFileSync(path.join(dir,'evidence.jsonl'),[row,{...row,id:'b',claim:'Fabricated finding',quote:'This claim is unsupported and this passage never appears in the source material.'}].map(x=>JSON.stringify(x)).join('\n'))
  writeQualityGateSnapshot(ws,OUT,[{gate:'claim_support',passed:false,blockers:['quote mismatch'],warnings:[]}])
  const report=savePartialResearchReport(ws,OUT,true)!
  expect(report.findings).toBe(true)
  const text=fs.readFileSync(report.filePath,'utf8')
  expect(text).toContain('Observed finding')
  expect(text).toContain('Утверждений с цитатами — 1')
  expect(text).not.toContain('Подтверждено утверждений')
  expect(text).not.toContain('Fabricated finding')
  expect(text).not.toContain('Stale rejected statement')
  expect(fs.readFileSync(path.join(dir,'report.md'),'utf8')).toBe('previous')
  expect(isResearchReportReady(ws,OUT)).toBe(false)
  fs.appendFileSync(path.join(dir,'evidence.jsonl'),'\n')
  expect(savePartialResearchReport(ws,OUT,true)).toBeUndefined()
  const search=savePartialResearchReport(ws,OUT,true,true)!
  expect(search.findings).toBe(false)
  expect(path.basename(search.filePath)).toBe('search-report.md')
  expect(fs.readFileSync(search.filePath,'utf8')).not.toContain('Observed finding')
  expect(fs.readFileSync(report.filePath,'utf8')).toBe(text)
  expect(fs.readFileSync(path.join(dir,'report.md'),'utf8')).toBe('previous')
})

it('describes every selected work beyond the minimum and keeps metadata out of the full-text table', () => {
  const dir = path.join(ws, OUT)
  ensureResearchRunSpec(ws, OUT, { thresholds: { minSelected: 1 } })
  const paper = 'We propose encoding a complete context in a single pass through a hypernetwork.'
  const snippet = 'The authors compare two approaches for parameter-efficient personalization.'
  fs.writeFileSync(path.join(dir, 'article.md'), [
    'Title: Header noise', 'URL: https://example.org/', 'Format: markdown', '', '---', '',
    'Author affiliations', '###### Abstract', '', paper, '', '## 1 Introduction', 'Unrelated section',
  ].join('\r\n'))
  const entries = [
    { ...makeEntry(1, 100), localPath: OUT+'/article.md' },
    { ...makeEntry(2, 80), readStatus:'failed', snippet },
    { ...makeEntry(3, 60), readStatus:'queued' },
    { ...makeEntry(4, 50), pinnedStatus:'rejected', screeningStatus:'rejected' },
  ]
  fs.writeFileSync(path.join(dir,'corpus.jsonl'),entries.map(e=>JSON.stringify(e)).join('\n'))
  const report = composeSynthesisReport(ws,'Test',OUT,false)
  const annotations = report.split('## Source Annotations')[1].split('## Review')[0]
  expect(annotations).toContain(paper)
  expect(annotations).not.toMatch(/Header noise|affiliations|Unrelated section|id04/)
  expect(annotations).toContain('*From search metadata.* '+snippet)
  expect(annotations).toContain('The title identifies the topic')
  expect(annotations.match(/^\*\*\d+\./gm)).toHaveLength(3)
  expect(report).not.toMatch(/\| S\d+ .*id02/)
})

it.each([true,false])('annotates partial reports without mutating checked inputs (has evidence %s)', async (hasEvidence) => {
  const {savePartialResearchReport} = await import('../electron/tools')
  const {writeQualityGateSnapshot,isQualityGateSnapshotFresh} = await import('../electron/quality-gates')
  const dir = path.join(ws,OUT)
  ensureResearchRunSpec(ws,OUT,{thresholds:{minSelected:1}})
  const quote = 'A stable training procedure yielded comparable results on both datasets.'
  const abstract = 'Авторы обучают гиперсеть генерировать адаптеры для каждого документа.'
  fs.writeFileSync(path.join(dir,'first.md'),quote)
  fs.writeFileSync(path.join(dir,'second.md'),'## Аннотация\n\n'+abstract)
  const entries = [
    {...makeEntry(1,90),localPath:OUT+'/first.md'},
    {...makeEntry(2,80),localPath:OUT+'/second.md',summary:'Устаревший вывод',summaryLang:'ru'},
  ]
  fs.writeFileSync(path.join(dir,'corpus.jsonl'),entries.map(e=>JSON.stringify(e)).join('\n'))
  if (hasEvidence) fs.writeFileSync(path.join(dir,'evidence.jsonl'),JSON.stringify({
    id:'C-good',claim:'Observed result',planItemId:'Q1',sourceIdxs:[],support:'supports',status:'supported',quote,corpusIds:['id01'],
  }))
  writeQualityGateSnapshot(ws,OUT,[{gate:'plan_progress',passed:false,blockers:['gap'],warnings:[]}])
  const inputs = () => ['corpus.jsonl','run.json','quality-gates.json'].map(f=>fs.readFileSync(path.join(dir,f),'utf8'))
  const before = inputs()
  const report = savePartialResearchReport(ws,OUT,true)!
  expect(report.findings).toBe(hasEvidence)
  const text = fs.readFileSync(report.filePath,'utf8')
  expect(text).toContain(abstract)
  expect(text).not.toMatch(/Нет проверенной цитаты|Устаревший вывод/)
  expect(text.match(/^\*\*\d+\./gm)).toHaveLength(2)
  expect(text.includes('Observed result')).toBe(hasEvidence)
  expect(inputs()).toEqual(before)
  expect(isQualityGateSnapshotFresh(ws,OUT)).toBe(true)
})
