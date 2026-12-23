import type { ResearchPresetId } from '../../research-presets'
import { candidateLimit, reviewTarget, explicitLiteratureReview } from '../../research-limits'
import type { NewResearchRequest } from '../components/NewResearchDialog'
import { RESEARCH_PROFILES } from '../../research-profiles'
import { makeResearchRunDirFromTopic } from '../../research-slug'
import { normalizeAllowedSearchTools } from '../../search-sources'

export function presetForResearch(request: NewResearchRequest): ResearchPresetId {
  if (request.mode === 'reproduction') return 'paper-reproduction'
  if (request.profileId === 'universal' && (request.mode === 'deep' || request.mode === 'systematic' || request.mode === 'idea-scout')) return 'deep-research'
  const profile = RESEARCH_PROFILES.find(p => p.id === request.profileId) ?? RESEARCH_PROFILES[0]
  return profile.presetIds[0]
}

export function buildResearchPrompt(request: NewResearchRequest, runDir = makeResearchRunDirFromTopic(request.topic)): string {
  const profile = RESEARCH_PROFILES.find((p) => p.id === request.profileId) ?? RESEARCH_PROFILES[0]
  const dateRange = request.dateRange === 'custom'
    ? request.customDateRange || 'custom range not specified'
    : request.dateRange
  const reportLanguageLabel = request.reportLanguage === 'ru' ? 'Russian / русский' : 'English'
  // Resolve the date range into explicit year bounds so the period is actually
  // ENFORCED by search (year_from/year_to) and screening (strict cutoff). Without
  // explicit years, strict_date_range has nothing to compare against and is a no-op.
  const nowYear = new Date().getFullYear()
  const yearBounds: { from?: number; to?: number } = (() => {
    switch (request.dateRange) {
      case 'any': return {}
      case 'last-year': return { from: nowYear - 1, to: nowYear }
      case 'last-2-years': return { from: nowYear - 2, to: nowYear }
      case 'since-2024': return { from: 2024, to: nowYear }
      case 'custom': {
        const ys = (request.customDateRange.match(/\b(?:19|20)\d{2}\b/g) || []).map(Number)
        return ys.length ? { from: Math.min(...ys), to: Math.max(...ys) } : {}
      }
      default: return {}
    }
  })()
  const fromDate = request.dateRange === 'custom'
    ? (request.customDateRange.split('..')[0]?.trim() || (yearBounds.from ? `${yearBounds.from}-01-01` : ''))
    : (yearBounds.from ? `${yearBounds.from}-01-01` : '')
  const toDate = request.dateRange === 'custom'
    ? (request.customDateRange.split('..')[1]?.trim() || (yearBounds.to ? `${yearBounds.to}-12-31` : ''))
    : (yearBounds.to ? `${yearBounds.to}-12-31` : '')
  const hasBounds = yearBounds.from != null || yearBounds.to != null
  const yearArgs = hasBounds
    ? `\`year_from: ${yearBounds.from ?? '*'}\`, \`year_to: ${yearBounds.to ?? nowYear}\`, `
    : ''
  // A genuine SUB-YEAR window (custom "YYYY-MM-DD..YYYY-MM-DD") must be enforced at day
  // precision, not floored to a calendar year. For coarse enum ranges (last-2-years, etc.)
  // year granularity is the intent, so we keep year_from/year_to only.
  const isDayWindow = request.dateRange === 'custom' && /^\d{4}-\d{2}-\d{2}\.\.\d{4}-\d{2}-\d{2}$/.test(request.customDateRange.trim())
  const screenDateArgs = isDayWindow
    ? `\`from_date: ${fromDate}\`, \`to_date: ${toDate}\`, `
    : yearArgs
  // Non-academic ("general") topics use a separate, web-first contract: the tuned
  // academic pipeline stays the default, but for the general profile we tell the
  // agent to rely on web search and we relax academic-only quality gates.
  // researchKind is classified at intake (model + heuristic safety net) and is
  // independent of the profile domain. A consumer/market topic mapped to the
  // finance profile must NOT trigger the academic science pipeline. Fall back to
  // the old profile-domain heuristic only if the field is somehow unset.
  const researchKind = request.researchKind === 'general' || request.researchKind === 'academic'
    ? request.researchKind
    : (profile.domain === 'general' ? 'general' : 'academic')
  const isGeneral = researchKind === 'general'
  const strictReviews = request.requireReviewSources || explicitLiteratureReview(request.topic, request.extraDirections)
  const restrictedSources = normalizeAllowedSearchTools(request.allowedSearchTools)
  return [
    '# Start managed research run',
    '',
    `Topic: ${request.topic}`,
    `Research profile: ${profile.label} (${profile.domain})`,
    `Mode: ${request.mode}`,
    `Date range: ${dateRange}${hasBounds ? ` (years ${yearBounds.from ?? '*'}–${yearBounds.to ?? nowYear})` : ' (no date restriction)'}`,
    `Max sources: ${candidateLimit(request)}`,
    ...(candidateLimit(request) > request.maxSources ? [
      `Initial candidates: ${request.maxSources}`,
      'Screen first. Expand only for unmet requirements.',
    ] : []),
    `Need full text: ${request.needFullText ? 'yes' : 'no'}`,
    `Minimum selected sources: ${request.minSelectedSources}`,
    `Minimum full-text reads: ${request.minFullTextReads}`,
    `Evidence per plan section: ${request.evidencePerSection}`,
    `Strict date range: ${request.strictDateRange ? 'yes' : 'no'}`,
    `Require quality pass before report: ${request.requireQualityPass ? 'yes' : 'no'}`,
    `Report language: ${reportLanguageLabel}`,
    `Research artifact directory: ${runDir}`,
    `Requested outputs: ${request.outputs.join(', ') || 'brief'}`,
    `User-review checkpoints: ${request.checkpoints.join(', ') || 'none'}`,
    request.extraDirections ? `Extra directions: ${request.extraDirections}` : '',
    '',
    'Run this as a managed investigation. Use the exact research artifact directory as output_dir.',
    restrictedSources ? `Allowed search sources: ${restrictedSources.join(', ')}. Use only these discovery tools.` : '',
    hasBounds
      ? `Apply the same ${isDayWindow ? 'day' : 'year'} bounds to discovery and screening. ${request.strictDateRange ? 'Exclude out-of-range sources and review undated ones before selection.' : 'Prefer in-range results. Older foundational works are allowed.'}`
      : 'No date filter.',
    `- screen_corpus: min_selected: ${request.minSelectedSources}, max_selected: ${Math.min(request.maxSources, Math.max(request.minSelectedSources + 5, Math.round(request.minSelectedSources * 1.4)))}, ${screenDateArgs}strict_date_range: ${request.strictDateRange}, research_kind: '${researchKind}'.`,
    `- run_quality_gates: min_selected: ${request.minSelectedSources}, min_full_text_reads: ${request.minFullTextReads}, evidence_per_section: ${request.evidencePerSection}, research_kind: '${researchKind}'.`,
    isGeneral
      ? 'Prefer authoritative original sources. No academic survey or recency quota.'
      : `Review policy: ${strictReviews ? 'required' : 'supplementary'}\nSearch topic + survey alongside primary studies. Use short queries pairing method + one task or synonym. Change allowed indexes on failure. ${strictReviews ? 'Require' : 'Aim for'} ${reviewTarget(request.minSelectedSources)} reviews${request.minFullTextReads ? ' with full text' : ''}.${strictReviews ? '' : ' Disclose gaps after targeted search.'} Screen early.`,
    `Describe every distinct selected work, distinguishing full text from abstract-only material. Separate discovery counts from actual reads. Disclose shortfalls.`,
    request.requireQualityPass ? 'Require passing checks before generating the report.' : 'Include unresolved limitations in any permitted draft.',
    request.reportLanguage === 'ru'
      ? 'Пиши по-русски. Один пункт плана — один короткий вопрос. Названия моделей и цитаты оставляй в оригинале. Для обычных слов используй русский перевод. Перед сохранением проверь грамматику и убери повторы.'
      : 'Write questions, progress and findings in clear English. Keep original names and verbatim quotations.',
    request.outputs.includes('ideas') ? 'Deliver proposed experiments as separate idea cards based on the findings. Do not turn the request for a new idea into a mandatory evidence question. Keep the requested question count.' : '',
    request.checkpoints.includes('plan') ? 'Stop after saving the plan. Let the interface display the approval request.' : '',
    request.checkpoints.includes('corpus') ? 'Pause after building the corpus for source selection.' : '',
    request.checkpoints.includes('evidence') ? 'Pause after extraction for evidence review.' : '',
    request.checkpoints.includes('report') ? 'Before the report, summarize gaps and ask for approval.' : '',
    'Between requested checkpoints proceed autonomously. Start with plan_research, without a separate task plan.',
  ].filter(Boolean).join('\n')
}
