/** Shared domain bounds: they apply before either CLI or UI consumes model output. */
export const RESEARCH_NUMBER_LIMITS = {
  maxSources: [10, 200],
  minSelectedSources: [1, 200],
  minFullTextReads: [0, 200],
  evidencePerSection: [1, 20],
} as const

// An intake estimate reserves up to two additional batches. Manual and
// legacy requests retain their explicit ceiling.
export function candidateLimit(request: {
  automaticSourceBudget?: boolean; mode: string; researchKind?: string; maxSources: number
}) {
  return request.automaticSourceBudget && request.mode === 'deep' && request.researchKind === 'academic'
    ? Math.min(RESEARCH_NUMBER_LIMITS.maxSources[1], request.maxSources * 3)
    : request.maxSources
}

export function reviewTarget(minSelected:number, override?:unknown) {
  return Math.max(1, Math.min(3, Number(override) || Math.ceil(minSelected * 0.12)))
}

export function explicitLiteratureReview(topic: string, directions = ''): boolean {
  return /обзор(?:а|у|ом|е)?\s+(?:научной\s+)?литератур|систематическ[а-я]+\s+обзор|\b(?:literature|systematic|scoping) review\b/iu.test([topic, directions].join(' '))
}
