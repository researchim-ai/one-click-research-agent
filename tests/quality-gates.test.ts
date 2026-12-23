import { describe, it, expect, beforeEach, afterEach } from 'vitest'
import * as fs from 'fs'
import * as os from 'os'
import * as path from 'path'
import { runQualityGates, readQualityGateSnapshot, writeQualityGateSnapshot } from '../electron/quality-gates'
import { applyGateEscapeValve, GATE_DOWNGRADE_AFTER_ATTEMPTS } from '../electron/research-workflow'

let ws: string
const OUT = '.research/run'

const YEAR = new Date().getFullYear()

function corpusEntry(i: number, over: Partial<Record<string, any>> = {}) {
  return {
    id: `c${i}`,
    title: `Paper ${i}`,
    url: `https://example.org/${i}`,
    tier: 'primary',
    status: 'read',
    score: 50 - i,
    tags: [],
    addedAt: 0,
    updatedAt: 0,
    year: YEAR,
    screeningStatus: 'selected',
    readStatus: 'read',
    publicationType: 'method',
    topicalPrecisionScore: 80,
    subQuestions: [],
    ...over,
  }
}

function writeCorpus(entries: any[]) {
  const run = path.join(ws, OUT)
  fs.mkdirSync(run, { recursive: true })
  fs.writeFileSync(path.join(run, 'corpus.jsonl'), entries.map((e) => JSON.stringify(e)).join('\n') + '\n')
}

function writePlan() {
  const run = path.join(ws, OUT)
  fs.mkdirSync(run, { recursive: true })
  fs.writeFileSync(path.join(run, 'plan.md'), [
    '# Plan',
    '- [x] Q1. Methods',
    '- [x] Q2. Reasoning',
    '- [x] Q3. Rewards',
    '- [x] Q4. Benchmarks',
    '- [x] Q5. Reproducibility',
    '- [x] Q6. Safety',
  ].join('\n'))
}

function writeReport(content: string) {
  const run = path.join(ws, OUT)
  fs.mkdirSync(run, { recursive: true })
  fs.writeFileSync(path.join(run, 'report.md'), content)
}

beforeEach(() => {
  ws = fs.mkdtempSync(path.join(os.tmpdir(), 'qgates-'))
})
afterEach(() => {
  fs.rmSync(ws, { recursive: true, force: true })
})

describe('runQualityGates', () => {
  it('passes source/selected coverage and fails review coverage for a survey-less corpus', () => {
    writeCorpus(Array.from({ length: 6 }, (_, i) => corpusEntry(i)))
    const { results } = runQualityGates(ws, undefined, { minSources: 5, outputDir: OUT } as any)
    const byGate = Object.fromEntries(results.map((r) => [r.gate, r]))
    expect(byGate.source_coverage.passed).toBe(true)
    expect(byGate.selected_corpus_minimum.passed).toBe(true)
    expect(byGate.review_source_coverage.passed).toBe(false)
  })

  it('general research relaxes academic-only gates (review coverage + recency)', () => {
    // Survey-less corpus with NO publication year — academic would fail review+recency.
    const entries = Array.from({ length: 6 }, (_, i) => corpusEntry(i, { year: undefined, publicationType: 'unknown' }))
    writeCorpus(entries)

    const academic = runQualityGates(ws, undefined, { minSources: 5, outputDir: OUT } as any).results
    const aBy = Object.fromEntries(academic.map((r) => [r.gate, r]))
    expect(aBy.review_source_coverage.passed).toBe(false)
    expect(aBy.recency.passed).toBe(false)

    const general = runQualityGates(ws, undefined, { minSources: 5, outputDir: OUT, researchKind: 'general' } as any).results
    const gBy = Object.fromEntries(general.map((r) => [r.gate, r]))
    expect(gBy.review_source_coverage.passed).toBe(true)
    expect(gBy.recency.passed).toBe(true)
    // Non-academic relaxation must NOT touch the core gates.
    expect(gBy.source_coverage.passed).toBe(true)
    expect(gBy.selected_corpus_minimum.passed).toBe(true)
    expect(gBy.topical_precision.passed).toBe(true)
  })

  it('selected_corpus_minimum blocker is raw-aware: directs to screen, not search, when unscreened items exist', () => {
    // 5 selected, target 50, but 40 raw (unscreened) items already gathered. The blocker
    // must tell the agent to screen_corpus first, not to keep searching for more sources.
    const selected = Array.from({ length: 5 }, (_, i) => corpusEntry(i))
    const raw = Array.from({ length: 40 }, (_, i) => corpusEntry(100 + i, { screeningStatus: 'raw', status: 'candidate', readStatus: 'not_read' }))
    writeCorpus([...selected, ...raw])

    const { results } = runQualityGates(ws, undefined, { minSources: 5, minSelected: 50, outputDir: OUT } as any)
    const gate = results.find((r) => r.gate === 'selected_corpus_minimum')!
    expect(gate.passed).toBe(false)
    const blocker = gate.blockers.join('\n')
    expect(blocker).toContain('UNSCREENED')
    expect(blocker).toContain('screen_corpus')
  })

  it('passes review coverage when a survey is present', () => {
    const entries = Array.from({ length: 6 }, (_, i) => corpusEntry(i))
    entries[0].publicationType = 'survey'
    writeCorpus(entries)
    const { results } = runQualityGates(ws, undefined, { minSources: 5, outputDir: OUT } as any)
    const review = results.find((r) => r.gate === 'review_source_coverage')!
    expect(review.passed).toBe(true)
  })

  it('writes a readable snapshot to disk', () => {
    writeCorpus(Array.from({ length: 6 }, (_, i) => corpusEntry(i)))
    runQualityGates(ws, undefined, { minSources: 5, outputDir: OUT } as any)
    const snap = readQualityGateSnapshot(ws, OUT)
    expect(snap).not.toBeNull()
    expect(snap!.total).toBeGreaterThan(0)
  })

  it('fails final_report_structure for a long but non-interactive evidence dump', () => {
    writePlan()
    writeCorpus(Array.from({ length: 6 }, (_, i) => corpusEntry(i, { publicationType: i === 0 ? 'survey' : 'method' })))
    writeReport([
      '# Report',
      '',
      '## Краткое резюме',
      'Текст отчёта. '.repeat(180),
      '## Метод',
      'Текст отчёта. '.repeat(180),
      '## Метрики',
      'Текст отчёта. '.repeat(180),
      '## Ограничения',
      'Текст отчёта. '.repeat(180),
      '## Тренды',
      'Текст отчёта. '.repeat(180),
    ].join('\n'))

    const { results } = runQualityGates(ws, undefined, { minSources: 5, outputDir: OUT } as any)
    const gate = results.find((r) => r.gate === 'final_report_structure')!

    expect(gate.passed).toBe(false)
    expect(gate.blockers.join('\n')).toContain('interactive narrative synthesis')
  })

  it('passes final_report_structure for an interactive linked synthesis report', () => {
    writePlan()
    writeCorpus(Array.from({ length: 8 }, (_, i) => corpusEntry(i, {
      id: `abcdef000${i}`,
      publicationType: i === 0 ? 'survey' : 'method',
      url: `https://example.org/paper-${i}`,
      localPath: `${OUT}/fulltext/abcdef000${i}.md`,
      subQuestions: [`Q${(i % 6) + 1}`],
    })))
    const sourceLinks = Array.from({ length: 12 }, (_, i) => `[abcdef000${i % 8}](https://example.org/paper-${i % 8})`).join(', ')
    const fullTextRows = Array.from({ length: 8 }, (_, i) => `| S${i + 1} | [Paper ${i}](https://example.org/paper-${i}) | method | high | Q${(i % 6) + 1} | [full text](fulltext/abcdef000${i}.md) | \`abcdef000${i}\` |`).join('\n')
    const qSections = Array.from({ length: 6 }, (_, i) => [
      `## Q${i + 1}. Section ${i + 1}`,
      '',
      `**Coverage:** 3 claims; primary/benchmark/safety=2; survey=1; metadata-only=${i === 0 ? 1 : 0}.`,
      '',
      `- **Claim ${i + 1}.** Evidence: ${sourceLinks}.`,
      `  Strength: ${i === 0 ? 'metadata-only' : 'strong'}; type: primary_result; confidence=high.`,
      '  Quote: "A concrete quoted passage supports this claim and gives enough context for review."',
      '',
    ].join('\n')).join('\n')
    writeReport([
      '# Interactive Report',
      '',
      '## Краткое резюме',
      'Связный синтез с кликабельными ссылками. '.repeat(80),
      '',
      '## Как пользоваться отчётом',
      `Ссылки на источники: ${sourceLinks}.`,
      '',
      '## Матрица направлений',
      '| Направление | Reward / signal | Типовые методы | Evidence links |',
      '|---|---|---|---|',
      `| RLHF | preferences | PPO/DPO/GRPO | ${sourceLinks} |`,
      `| RLVR | verifiable | GRPO | ${sourceLinks} |`,
      '',
      '## Метод и подход к отбору источников',
      'Методология отбора и screening. '.repeat(70),
      '',
      '## Метрики и критерии оценки',
      'Benchmarks, evaluation, reward signals. '.repeat(70),
      '',
      '## Доказательная база',
      '| # | Источник | Тип | Приоритет | План | Локальный артефакт | Corpus ID |',
      '|---|---|---|---|---|---|---|',
      fullTextRows,
      '',
      // Use the exact heading composeSynthesisReport emits for ru reports.
      '## Недоступные источники высокого приоритета',
      '- [abcdef0000](https://example.org/paper-0): metadata-only / abstract-only caveat documented.',
      '',
      qSections,
      '## Сквозная интерпретация',
      'Синтез по направлениям. '.repeat(90),
      '',
      '## Ограничения и риски интерпретации',
      'metadata-only evidence and abstract-only caveats are weaker than full-text evidence.',
      '',
      '## Практические выводы',
      'Практические выводы. '.repeat(40),
      '',
      '## Тренды и дальнейшие направления',
      'Тренды и будущие направления. '.repeat(80),
    ].join('\n'))

    const { results } = runQualityGates(ws, undefined, { minSources: 5, outputDir: OUT } as any)
    const gate = results.find((r) => r.gate === 'final_report_structure')!

    expect(gate.passed).toBe(true)
  })

  // Regression: the gate's unavailable-source detection must accept the exact
  // headings composeSynthesisReport emits. A mismatch (the gate looked for
  // "Недоступные high-priority источники" while the generator wrote
  // "Недоступные источники высокого приоритета") made the gate impossible to
  // satisfy for ru reports and the agent regenerated report.md forever.
  for (const heading of ['## Недоступные источники высокого приоритета', '## Unavailable High-Priority Sources']) {
    it(`accepts the real generator unavailable-source heading "${heading}"`, () => {
      writePlan()
      writeCorpus(Array.from({ length: 8 }, (_, i) => corpusEntry(i, {
        id: `abcdef000${i}`,
        publicationType: i === 0 ? 'survey' : 'method',
        url: `https://example.org/paper-${i}`,
        localPath: `${OUT}/fulltext/abcdef000${i}.md`,
        subQuestions: [`Q${(i % 6) + 1}`],
      })))
      const sourceLinks = Array.from({ length: 12 }, (_, i) => `[abcdef000${i % 8}](https://example.org/paper-${i % 8})`).join(', ')
      const fullTextRows = Array.from({ length: 8 }, (_, i) => `| S${i + 1} | [Paper ${i}](https://example.org/paper-${i}) | method | high | Q${(i % 6) + 1} | [full text](fulltext/abcdef000${i}.md) | \`abcdef000${i}\` |`).join('\n')
      const qSections = Array.from({ length: 6 }, (_, i) => [
        `## Q${i + 1}. Section ${i + 1}`,
        '',
        `**Coverage:** 3 claims; primary/benchmark/safety=2; survey=1; metadata-only=${i === 0 ? 1 : 0}.`,
        '',
        `- **Claim ${i + 1}.** Evidence: ${sourceLinks}.`,
        `  Strength: ${i === 0 ? 'metadata-only' : 'strong'}; type: primary_result; confidence=high.`,
        '  Quote: "A concrete quoted passage supports this claim and gives enough context for review."',
        '',
      ].join('\n')).join('\n')
      writeReport([
        '# Interactive Report', '',
        '## Краткое резюме', 'Связный синтез с кликабельными ссылками. '.repeat(80), '',
        '## Как пользоваться отчётом', `Ссылки на источники: ${sourceLinks}.`, '',
        '## Матрица направлений',
        '| Направление | Reward / signal | Типовые методы | Evidence links |',
        '|---|---|---|---|',
        `| RLHF | preferences | PPO/DPO/GRPO | ${sourceLinks} |`,
        `| RLVR | verifiable | GRPO | ${sourceLinks} |`, '',
        '## Метод и подход к отбору источников', 'Методология отбора и screening. '.repeat(70), '',
        '## Метрики и критерии оценки', 'Benchmarks, evaluation, reward signals. '.repeat(70), '',
        '## Доказательная база',
        '| # | Источник | Тип | Приоритет | План | Локальный артефакт | Corpus ID |',
        '|---|---|---|---|---|---|---|',
        fullTextRows, '',
        heading,
        '- [abcdef0000](https://example.org/paper-0): metadata-only / abstract-only caveat documented.', '',
        qSections,
        '## Сквозная интерпретация', 'Синтез по направлениям. '.repeat(90), '',
        '## Ограничения и риски интерпретации', 'metadata-only evidence and abstract-only caveats are weaker than full-text evidence.', '',
        '## Практические выводы', 'Практические выводы. '.repeat(40), '',
        '## Тренды и дальнейшие направления', 'Тренды и будущие направления. '.repeat(80),
      ].join('\n'))

      const { results } = runQualityGates(ws, undefined, { minSources: 5, outputDir: OUT } as any)
      const gate = results.find((r) => r.gate === 'final_report_structure')!
      expect(gate.passed).toBe(true)
    })
  }
})

describe('plan checkbox auto-reconciliation from evidence', () => {
  function writeUncheckedPlan() {
    const run = path.join(ws, OUT)
    fs.mkdirSync(run, { recursive: true })
    fs.writeFileSync(path.join(run, 'plan.md'), [
      '# Plan',
      '- [ ] Q1. Covered topic',
      '- [ ] Q2. Uncovered topic',
      '- [x] Q3. Already done',
    ].join('\n'))
  }
  function writeEvidence(rows: any[]) {
    const run = path.join(ws, OUT)
    fs.mkdirSync(run, { recursive: true })
    fs.writeFileSync(path.join(run, 'evidence.jsonl'), rows.map((r) => JSON.stringify(r)).join('\n') + '\n')
  }

  it('checks a plan item that has assigned+read sources and enough supported evidence, but not an uncovered one', () => {
    writeUncheckedPlan()
    // Two read+selected sources assigned to Q1; none to Q2.
    writeCorpus([
      corpusEntry(0, { id: 'c1', subQuestions: ['Q1'] }),
      corpusEntry(1, { id: 'c2', subQuestions: ['Q1'] }),
    ])
    writeEvidence([
      { id: 'e1', claim: 'Claim one for Q1', planItemId: 'Q1', status: 'supported', sourceIdxs: [], corpusIds: ['c1'], quote: 'q1' },
      { id: 'e2', claim: 'Claim two for Q1', planItemId: 'Q1', status: 'supported', sourceIdxs: [], corpusIds: ['c2'], quote: 'q2' },
    ])

    runQualityGates(ws, undefined, { minSources: 2, outputDir: OUT, evidencePerSection: 2 } as any)

    const plan = fs.readFileSync(path.join(ws, OUT, 'plan.md'), 'utf-8')
    expect(plan).toMatch(/- \[x\] Q1\./) // auto-checked from real coverage
    expect(plan).toMatch(/- \[ \] Q2\./) // genuinely uncovered → stays open
    expect(plan).toMatch(/- \[x\] Q3\./) // pre-existing state preserved
  })
})

describe('escape valve end-to-end on disk', () => {
  it('downgrades review_source_coverage after repeated runs WITH genuine extra searching, and persists it', () => {
    writeCorpus(Array.from({ length: 6 }, (_, i) => corpusEntry(i)))

    const bumpSearchCalls = (n: number) => {
      const p = path.join(ws, OUT, 'run.json')
      const spec = fs.existsSync(p) ? JSON.parse(fs.readFileSync(p, 'utf-8')) : {}
      spec.searchCallsTotal = (Number(spec.searchCallsTotal) || 0) + n
      fs.mkdirSync(path.join(ws, OUT), { recursive: true })
      fs.writeFileSync(p, JSON.stringify(spec))
    }

    let downgradedFinal: string[] = []
    for (let attempt = 0; attempt < GATE_DOWNGRADE_AFTER_ATTEMPTS; attempt++) {
      // review_source_coverage is search-recoverable: the escape valve only gives up once the
      // agent has actually gone and searched for more (survey/review) sources between runs.
      bumpSearchCalls(2)
      const { results: raw } = runQualityGates(ws, undefined, { minSources: 5, outputDir: OUT } as any)
      const { results, downgraded } = applyGateEscapeValve(ws, OUT, raw)
      if (downgraded.length) writeQualityGateSnapshot(ws, OUT, results)
      downgradedFinal = downgraded
    }

    expect(downgradedFinal).toContain('review_source_coverage')
    const snap = readQualityGateSnapshot(ws, OUT)
    expect(snap!.failed.some((r) => r.gate === 'review_source_coverage')).toBe(false)

    const runJson = JSON.parse(fs.readFileSync(path.join(ws, OUT, 'run.json'), 'utf-8'))
    expect(runJson.downgradedGates).toContain('review_source_coverage')
    expect(runJson.gateAttempts.review_source_coverage).toBeGreaterThanOrEqual(GATE_DOWNGRADE_AFTER_ATTEMPTS)
  })
})

it('requires full-text reviews only when reading is required and identifies a pending survey',()=>{
 const review=(minFullTextReads:number)=>runQualityGates(ws,undefined,{outputDir:OUT,minSources:1,minFullTextReads} as any).results.find(g=>g.gate==='review_source_coverage')!
 for (const state of [{status:'selected',readStatus:'not_read'},{textKind:'abstract'},{readStatus:'failed'}]){
  writeCorpus([corpusEntry(0,{publicationType:'survey',...state})])
  expect(review(1).passed).toBe(false)
  expect(review(0).passed).toBe(true)
  if(state.readStatus==='not_read')expect(review(1).blockers.join(' ')).toContain('read_corpus_item: c0')
 }
})

it('announces report readiness only after fresh final checks and never restarts the building status',async()=>{
  const {formatQualityGateUserStatus:status}=await import('../electron/quality-gates')
  const passed=[{gate:'claim_support',passed:true,blockers:[],warnings:[]}]
  writeCorpus([])
  writeQualityGateSnapshot(ws,OUT,passed)
  expect(status(ws,OUT,'ru')).toContain('формирую')
  expect(status(ws,OUT,'ru',true)).toBeNull()
  fs.writeFileSync(path.join(ws,OUT,'report.md'),'# Final')
  writeQualityGateSnapshot(ws,OUT,passed)
  expect(status(ws,OUT,'ru',true)).toContain('готов и проверен')
  expect(status(ws,OUT,'en',true)).toContain('ready and verified')
  fs.appendFileSync(path.join(ws,OUT,'report.md'),' changed')
  expect(status(ws,OUT,'en',true)).toBeNull()
})

it('only treats a review shortage as a limitation after targeted discovery and merge, never waiving other checks',async()=>{
 const {ensureResearchRunSpec}=await import('../electron/research-workflow')
 writeCorpus([corpusEntry(1)])
 const gates=()=>runQualityGates(ws,undefined,{outputDir:OUT,minSelected:12,minFullTextReads:8} as any).results
 const review=()=>gates().find(g=>g.gate==='review_source_coverage')!
 ensureResearchRunSpec(ws,OUT,{requestedThresholds:{reviewPolicy:'supplementary',requireQualityPass:true},searchCallsTotal:1,searchCallsAtLastBuild:1,searchSignatures:['search_arxiv|JEPA|']})
 expect(review().passed).toBe(false)
 ensureResearchRunSpec(ws,OUT,{searchSignatures:['search_arxiv|JEPA survey|'],searchCallsTotal:2})
 expect(review().passed).toBe(false)
 ensureResearchRunSpec(ws,OUT,{searchCallsAtLastBuild:2})
 expect(review()).toMatchObject({passed:true,warnings:[expect.stringContaining('0/2')]})
 expect(gates().filter(g=>!g.passed).map(g=>g.gate)).toEqual(expect.arrayContaining(['full_text_coverage','selected_corpus_minimum','evidence_base_integrity']))
 ensureResearchRunSpec(ws,OUT,{requestedThresholds:{reviewPolicy:'required',requireQualityPass:false}})
 expect(review().passed).toBe(false)
 for(let i=0;i<8;i++)expect(applyGateEscapeValve(ws,OUT,[review()]).results[0].passed).toBe(false)
})

it('does not count unread selected surveys as an exhausted search',async()=>{
 const {ensureResearchRunSpec}=await import('../electron/research-workflow')
 writeCorpus([corpusEntry(1,{publicationType:'survey',readStatus:'queued',status:'candidate'})])
 ensureResearchRunSpec(ws,OUT,{requestedThresholds:{reviewPolicy:'supplementary'},searchCallsTotal:1,searchCallsAtLastBuild:1,searchSignatures:['search_arxiv|JEPA survey|']})
 expect(runQualityGates(ws,undefined,{outputDir:OUT}).results.find(g=>g.gate==='review_source_coverage')?.passed).toBe(false)
})

it('does not count copies of the same claim toward the minimum evidence count',()=>{
  writeCorpus([corpusEntry(1,{subQuestions:['Q1']})])
  const rows=[1,2,3].map(i=>JSON.stringify({id:'C-'+i,claim:'The same finding.',planItemId:'Q1',
    status:'supported',sourceIdxs:[],corpusIds:['c1'],confidence:'high',support:'supports'}))
  fs.writeFileSync(path.join(ws,OUT,'evidence.jsonl'),rows.join('\n')+'\n')
  const gates=runQualityGates(ws,undefined,{outputDir:OUT,minEvidence:3})
  expect(gates.results.find(g=>g.gate==='evidence_coverage')).toMatchObject({passed:false,score:33})
})
