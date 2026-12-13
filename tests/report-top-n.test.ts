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
    ensureResearchRunSpec(ws, OUT, { thresholds: { minSelected: 3 } })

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
