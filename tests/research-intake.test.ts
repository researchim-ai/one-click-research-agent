import { describe, it, expect } from 'vitest'
import {
  applyResearchIntakePatch,
  defaultResearchRequest,
  missingResearchFields,
} from '../src/utils/research-intake'

describe('applyResearchIntakePatch — validation of a model-produced patch', () => {
  it('applies a corpus size chosen by the model', () => {
    const base = defaultResearchRequest('ru')
    const next = applyResearchIntakePatch(base, { topic: 'RL в LLM', maxSources: 50, minSelectedSources: 23, minFullTextReads: 14 })
    expect(next.maxSources).toBe(50)
    expect(next.minSelectedSources).toBe(23)
    expect(next.minFullTextReads).toBe(14)
  })

  it('clamps out-of-range numbers to the allowed bounds', () => {
    const base = defaultResearchRequest('ru')
    const next = applyResearchIntakePatch(base, { maxSources: 999, minSelectedSources: 0, minFullTextReads: -5 })
    expect(next.maxSources).toBe(200)
    expect(next.minSelectedSources).toBe(1)
    expect(next.minFullTextReads).toBe(0)
  })

  it('falls back to the base value when a number is not finite', () => {
    const base = defaultResearchRequest('ru')
    const next = applyResearchIntakePatch(base, { maxSources: Number.NaN })
    expect(next.maxSources).toBe(base.maxSources)
  })

  it('falls back to a valid profile id when the model returns an unknown profile', () => {
    const base = defaultResearchRequest('ru')
    const next = applyResearchIntakePatch(base, { profileId: 'made-up' as never })
    expect(next.profileId).toBe('universal')
  })

  it('keeps base outputs/checkpoints when the model omits them', () => {
    const base = defaultResearchRequest('ru')
    const next = applyResearchIntakePatch(base, { topic: 'x' })
    expect(next.outputs).toEqual(base.outputs)
    expect(next.checkpoints).toEqual(base.checkpoints)
  })

  it('defaults researchKind to general', () => {
    expect(defaultResearchRequest('ru').researchKind).toBe('general')
  })

  it('general research forces the universal profile even if the model picked a domain one', () => {
    const base = defaultResearchRequest('ru')
    // a consumer topic the model mislabeled as "finance" must drop back to universal/general
    const consumer = applyResearchIntakePatch(base, { topic: 'стоимость квартир в Магадане', profileId: 'finance', researchKind: 'general' })
    expect(consumer.researchKind).toBe('general')
    expect(consumer.profileId).toBe('universal')
  })

  it('academic research keeps the chosen domain profile', () => {
    const base = defaultResearchRequest('ru')
    const scholarly = applyResearchIntakePatch(base, { topic: 'обзор методов RL', profileId: 'ml-ai', researchKind: 'academic' })
    expect(scholarly.researchKind).toBe('academic')
    expect(scholarly.profileId).toBe('ml-ai')
  })

  it('falls back to the base researchKind when the model sends an invalid value', () => {
    const base = defaultResearchRequest('ru')
    const next = applyResearchIntakePatch(base, { researchKind: 'bogus' as never })
    expect(next.researchKind).toBe(base.researchKind)
  })

  it('topic is the only hard requirement before a run can start', () => {
    const base = defaultResearchRequest('ru')
    expect(missingResearchFields(base)).toContain('topic')
    const ready = applyResearchIntakePatch(base, { topic: 'RL в LLM' })
    expect(missingResearchFields(ready)).not.toContain('topic')
  })

  it('accepts short acronym topics like "RL" (no 3-char minimum)', () => {
    // Regression: the model correctly extracts topic "RL" from "RL за последний месяц",
    // but a 3-char minimum treated it as missing and re-asked "what should we research?".
    const base = defaultResearchRequest('ru')
    const ready = applyResearchIntakePatch(base, { topic: 'RL' })
    expect(missingResearchFields(ready)).not.toContain('topic')
  })
})

it('reserves extra discovery only for estimated deep academic budgets', async () => {
  const { buildResearchPrompt } = await import('../src/utils/research-prompt')
  const { summarizeResearchRequest } = await import('../src/utils/research-intake')
  const { sanitizeResearchPatch } = await import('../electron/research-intake-parse')
  const { diskBrief } = await import('../electron/disk-research')
  const dir = '.research/hypernetworks'
  const draft = applyResearchIntakePatch(defaultResearchRequest('ru'), sanitizeResearchPatch({
    researchKind:'academic', topic:'Hypernetworks', maxSources:30, automaticSourceBudget:true,
    minSelectedSources:12, minFullTextReads:10, evidencePerSection:3,
  }))
  expect(summarizeResearchRequest(draft).flat().join(' ')).toContain('сначала до 30, при нехватке до 90')
  expect(diskBrief(buildResearchPrompt(draft,dir),dir)).toMatchObject({
    maxSources:90, initialCandidates:30, min:12, reads:10, perSection:3,
  })
  const fixed = applyResearchIntakePatch(draft,{maxSources:30})
  expect(diskBrief(buildResearchPrompt(fixed,dir),dir)?.maxSources).toBe(30)
  expect(buildResearchPrompt({...draft,maxSources:100},dir)).toContain('Max sources: 200')
})
