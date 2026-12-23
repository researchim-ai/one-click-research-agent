import { describe, it, expect, beforeAll } from 'vitest'
import path from 'path'
import {
  PROMPT_DEFS,
  renderPrompt,
  getRawPrompt,
  defaultPromptText,
  listPrompts,
  validateAllPrompts,
} from '../electron/prompts'

// Anchor the registry to the repo's shipped defaults regardless of CWD.
beforeAll(() => {
  process.env.OCA_PROMPTS_DIR = path.resolve(__dirname, '..', 'prompts')
})

describe('prompt registry integrity', () => {
  it('has a default file for every declared prompt and no placeholder typos', () => {
    expect(validateAllPrompts()).toEqual([])
  })

  it('ships a file for each id and reports them all as defaults out of the box', () => {
    const list = listPrompts()
    expect(list.length).toBe(PROMPT_DEFS.length)
    for (const p of list) {
      expect(p.text.length).toBeGreaterThan(0)
      expect(p.defaultText.length).toBeGreaterThan(0)
      expect(p.source).toBe('default')
      expect(p.overridden).toBe(false)
    }
  })
})

describe('renderPrompt', () => {
  it('substitutes every declared placeholder — nothing is left unresolved', () => {
    for (const def of PROMPT_DEFS) {
      const vars = Object.fromEntries(def.placeholders.map((k) => [k, `<<${k}>>`]))
      const out = renderPrompt(def.id, vars)
      expect(out, `${def.id} still has unresolved tokens`).not.toMatch(/\{\{\s*[a-zA-Z0-9_]+\s*\}\}/)
      for (const k of def.placeholders) expect(out).toContain(`<<${k}>>`)
    }
  })

  it('injects the current date into the intake prompt', () => {
    const out = renderPrompt('intake.system', { currentDate: '2026-07-13' })
    expect(out).toContain("Today's date is 2026-07-13")
    expect(out).toContain('YYYY-MM-DD..YYYY-MM-DD')
    // Every {{currentDate}} occurrence must be resolved.
    expect(out).not.toContain('{{currentDate}}')
  })

  it('renders the sub-researcher prompt with its runtime values', () => {
    const out = renderPrompt('sub_researcher.system', { task: 'compare optimizers', maxIters: 5, tools: 'search_web, search_arxiv' })
    expect(out).toContain('Task: compare optimizers')
    expect(out).toContain('at most 5 tool calls')
    expect(out).toContain('search_web, search_arxiv')
  })

  it('throws on an unknown prompt id', () => {
    expect(() => renderPrompt('does.not.exist')).toThrow(/Unknown prompt id/)
  })
})

describe('prompt resolution', () => {
  it('getRawPrompt returns the shipped default with a real path', () => {
    const raw = getRawPrompt('system.default')
    expect(raw.source).toBe('default')
    expect(raw.path).toMatch(/system\.default\.md$/)
    expect(raw.text).toBe(defaultPromptText('system.default'))
  })
})

it('keeps intake constraints readable by the production parser without competing workflows', async () => {
  const { buildResearchPrompt } = await import('../src/utils/research-prompt')
  const { defaultResearchRequest } = await import('../src/utils/research-intake')
  const { managedKickoffThresholds, managedKickoffScreenParams, managedSourceLimit } = await import('../electron/research-resume')
  const { hasPlanCheckpointRequest } = await import('../electron/research-checkpoints')
  const dir = '.research/2026-12-16_12-00-00_jepa'
  const kickoff = buildResearchPrompt({
    ...defaultResearchRequest('ru'), topic:'JEPA', researchKind:'academic', allowedSearchTools:['search_arxiv'],
    maxSources:30, minSelectedSources:12, minFullTextReads:10, evidencePerSection:2, requireQualityPass:true,
    strictDateRange:true, checkpoints:['plan'], dateRange:'custom',customDateRange:'2026-04-03..2026-04-25',
    extraDirections:'Сравни метрики при одинаковых условиях.'
  }, dir)
  expect(managedKickoffThresholds(kickoff, dir)).toEqual({researchKind:'academic',reviewPolicy:'supplementary',minSelected:12,minFullTextReads:10,evidencePerSection:2,requireQualityPass:true})
  expect(managedKickoffScreenParams(kickoff, dir)).toEqual({fromDate:'2026-04-03',toDate:'2026-04-25',strictDateRange:true,maxSelected:17})
  expect(managedSourceLimit(kickoff, dir)).toBe(30)
  expect(hasPlanCheckpointRequest([{role:'user', content:kickoff}])).toBe(true)
  expect(kickoff).toContain('Allowed search sources: search_arxiv.')
  expect(kickoff).toContain('Сравни метрики при одинаковых условиях.')
  expect(kickoff).not.toContain('shift the date window')
  expect(kickoff.length).toBeLessThan(2000)
})

it('preserves explicit literature review intent across the dialog and engine',async()=>{
 const {buildResearchPrompt}=await import('../src/utils/research-prompt')
 const {defaultResearchRequest}=await import('../src/utils/research-intake')
 const {managedKickoffThresholds}=await import('../electron/research-resume')
 const dir='.research/2026-12-18_12-00-00_jepa'
 for(const req of [{topic:'Обзор литературы о JEPA'},{topic:'JEPA',requireReviewSources:true},{topic:'JEPA',extraDirections:'Conduct a systematic review'}]){
  const msg=buildResearchPrompt({...defaultResearchRequest(),researchKind:'academic',...req},dir)
  expect(managedKickoffThresholds(msg,dir)?.reviewPolicy).toBe('required')
 }
})
