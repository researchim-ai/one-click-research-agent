/** Shared domain bounds: they apply before either CLI or UI consumes model output. */
export const RESEARCH_NUMBER_LIMITS = {
  maxSources: [10, 200],
  minSelectedSources: [1, 200],
  minFullTextReads: [0, 200],
  evidencePerSection: [1, 20],
} as const
