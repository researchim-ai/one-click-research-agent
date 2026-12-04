import * as fs from 'fs'
import * as path from 'path'
import { getResearchProfileByPresetId } from '../research-profiles'

export interface ResearchSkill {
  id: string
  name: string
  domain: string
  description: string
  triggers: string[]
  requiredTools: string[]
  prompt: string
}

export const BUILTIN_RESEARCH_SKILLS: ResearchSkill[] = [
  { id: 'benchmark-comparison', name: 'Benchmark Comparison', domain: 'machine-learning',
    description: 'Compare results under matching datasets, metrics and experimental conditions.', triggers: ['benchmark', 'leaderboard', 'ablation'], requiredTools: ['read_corpus_item', 'record_evidence', 'verify_claims'],
    prompt: 'Extract dataset/version, split, metric direction, baseline, model size, training/inference budget and hardware. Compare only compatible setups; separate author claims from independently reproduced results. Preserve uncertainties and unavailable details. Check ablations, evaluation leakage and whether reported differences justify a ranking.' },
  { id: 'protocol-analysis', name: 'Protocol Analysis', domain: 'biology',
    description: 'Extract study design, endpoints and protocol limitations.', triggers: ['protocol', 'cohort', 'assay'], requiredTools: ['read_corpus_item', 'record_evidence'],
    prompt: 'Extract study design, population/cohort, controls, randomization/blinding if stated, intervention, endpoints, follow-up and exclusions. Distinguish primary from exploratory endpoints and clinical from preclinical findings. Keep missing sample sizes, confidence intervals and methods explicitly unknown; do not infer causality or significance.' },
  { id: 'lemma-extraction', name: 'Lemma Extraction', domain: 'mathematics',
    description: 'Map lemma statements to assumptions, proofs and dependencies.', triggers: ['lemma', 'лемма'], requiredTools: ['read_file', 'parse_document', 'record_evidence'],
    prompt: 'Preserve the exact quantifiers and assumptions of each statement, its source/page and dependency on earlier results. Separate a theorem statement, a proved lemma, an informal argument and an open conjecture. Identify missing proof steps and potential counterexamples without inventing a proof.' },
  { id: 'latex-analysis', name: 'LaTeX Analysis', domain: 'mathematics',
    description: 'Inspect formulas, notation and derivation steps in mathematical documents.', triggers: ['latex', 'formula', 'формула'], requiredTools: ['read_file', 'parse_document'],
    prompt: 'Map symbols to definitions and domains before following a derivation. Preserve signs, indices, bounds and quantifiers. Flag extraction/OCR ambiguity instead of silently repairing a formula. Cite the source/page for equations; distinguish symbolic checks actually performed from suggested checks.' },
  { id: 'risk-analysis', name: 'Risk Analysis', domain: 'finance',
    description: 'Separate observed data, assumptions, forecasts and uncertainty.', triggers: ['risk', 'scenario', 'риск'], requiredTools: ['fetch_url', 'record_evidence', 'verify_claims'],
    prompt: 'Record dates, units, currencies, sample periods and data revisions. Separate observations, assumptions and forecasts. Examine downside scenarios, missing evidence, regime changes and sensitivity to inputs. Do not equate historical backtests with future performance or invent numerical probabilities.' },
  { id: 'dataset-audit', name: 'Dataset Audit', domain: 'general',
    description: 'Inspect data provenance, versions, quality and evaluation leakage.', triggers: ['dataset', 'data quality', 'датасет'], requiredTools: ['read_file', 'find_files', 'record_evidence'],
    prompt: 'Identify provenance, version, collection process, units, schema, missingness, duplicates, splits, representativeness and documented use restrictions. Check train/test overlap and leakage. Distinguish measured issues from proposed checks and metadata descriptions; report what data was actually accessible.' },
  { id: 'experiment-log', name: 'Experiment Log', domain: 'reproducibility',
    description: 'Record an auditable account of attempted experiments and results.', triggers: ['experiment', 'run log', 'эксперимент'], requiredTools: ['execute_command', 'write_file', 'read_file'],
    prompt: 'Record the hypothesis, exact command/configuration, revisions, seed, hardware, asset hashes, exit status, runtime and output paths. Distinguish planned, started, completed, failed and interrupted work. Preserve failed runs. Never claim execution, a passed test or a metric that was not observed. Respect runtime permissions.' },
  { id: 'dependency-audit', name: 'Dependency Audit', domain: 'reproducibility',
    description: 'Check the environment and reproducibility of required dependencies.', triggers: ['dependency', 'environment', 'зависимости'], requiredTools: ['read_file', 'find_files', 'execute_command'],
    prompt: 'Inspect manifests, lockfiles, runtime/compiler and accelerator requirements. Separate declared versions from installed versions and verified compatibility. Prefer a reproducible project-local environment for requested experiments; preserve user changes and record exact install/build failures. Do not call missing assets or unavailable hardware a successful reproduction.' },
  {
    id: 'literature-review',
    name: 'Literature Review',
    domain: 'general',
    description: 'Plan, search, screen, compare, synthesize and report a literature review.',
    triggers: ['literature', 'survey', 'state of the art', 'обзор', 'литература'],
    requiredTools: ['plan_research', 'build_corpus', 'get_citations', 'record_evidence', 'reflect', 'run_quality_gates'],
    prompt: 'Use a staged literature review: define scope, build corpus, dedupe/rank sources, read full text for primary papers, record claim-level evidence, reflect on gaps, then verify claims before reporting.',
  },
  {
    id: 'evidence-synthesis',
    name: 'Evidence Synthesis',
    domain: 'general',
    description: 'Turn sources into claim-evidence rows and contradiction-aware synthesis.',
    triggers: ['evidence', 'claims', 'contradictions', 'доказательства', 'противоречия'],
    requiredTools: ['record_evidence', 'evidence_matrix', 'verify_claims', 'reflect'],
    prompt: 'For each important conclusion, record a claim with supporting source ids, quote if available, confidence, and support type. Treat unsupported claims as hypotheses.',
  },
  {
    id: 'source-verification',
    name: 'Source Verification',
    domain: 'general',
    description: 'Check URLs, citation references and report readiness.',
    triggers: ['verify', 'citations', 'sources', 'проверь источники'],
    requiredTools: ['verify_sources', 'verify_claims', 'run_quality_gates'],
    prompt: 'Before final output, verify live sources, check that citation ids exist, and list unverified claims or stale sources explicitly.',
  },
  {
    id: 'paper-reproduction',
    name: 'Paper Reproduction',
    domain: 'reproducibility',
    description: 'Map claims to code/data/assets and produce an executable reproduction checklist.',
    triggers: ['reproduce', 'baseline', 'github', 'воспроизвед', 'репрод'],
    requiredTools: ['search_arxiv', 'search_web', 'fetch_url', 'parse_document', 'execute_command', 'plan_research'],
    prompt: 'Map target claims to required artifacts: paper, code, environment, data, weights and metrics. Run only approved commands and keep an experiment log.',
  },
  {
    id: 'biomedical-literature-review',
    name: 'Biomedical Literature Review',
    domain: 'biology',
    description: 'Screen biomedical papers with attention to study design, cohorts, protocols and limitations.',
    triggers: ['pubmed', 'clinical', 'protein', 'gene', 'biomed', 'био'],
    requiredTools: ['search_pubmed', 'search_openalex', 'fetch_url', 'parse_document', 'record_evidence'],
    prompt: 'Use biomedical caution: capture study type, cohort/sample, controls, endpoints, limitations, and whether claims are clinical, preclinical or mechanistic.',
  },
  {
    id: 'proof-map',
    name: 'Proof Map',
    domain: 'mathematics',
    description: 'Decompose definitions, assumptions, lemmas, theorem statements and proof gaps.',
    triggers: ['proof', 'theorem', 'lemma', 'доказательство', 'теорема'],
    requiredTools: ['search_arxiv', 'parse_document', 'reflect', 'record_evidence'],
    prompt: 'Build a proof map: definitions, assumptions, lemmas, dependencies, proof skeleton and unresolved steps. Do not treat intuition as proof.',
  },
  {
    id: 'financial-memo',
    name: 'Financial Memo',
    domain: 'finance',
    description: 'Prepare risk-aware finance/economics memos with primary-source traceability.',
    triggers: ['finance', 'market', 'stock', 'sec', 'эконом', 'финанс'],
    requiredTools: ['search_web', 'fetch_url', 'parse_document', 'verify_sources'],
    prompt: 'Separate data from interpretation, include data dates, cite primary filings/data sources, and never present conclusions as guaranteed financial advice.',
  },
]

function customSkillsDir(workspace: string): string {
  return path.join(workspace, '.research', 'skills')
}

function parseCustomSkill(filePath: string): ResearchSkill | null {
  try {
    const raw = fs.readFileSync(filePath, 'utf-8')
    const id = path.basename(filePath, path.extname(filePath))
    const title = raw.match(/^#\s+(.+)$/m)?.[1]?.trim() || id
    const desc = raw.match(/^description:\s*(.+)$/mi)?.[1]?.trim() || raw.split('\n').slice(0, 5).join(' ').slice(0, 180)
    const tools = raw.match(/^tools:\s*(.+)$/mi)?.[1]?.split(',').map((s) => s.trim()).filter(Boolean) || []
    const domain = raw.match(/^domain:\s*(.+)$/mi)?.[1]?.trim() || 'custom'
    return { id, name: title, domain, description: desc, triggers: [id, title], requiredTools: tools, prompt: raw }
  } catch { return null }
}

export function listResearchSkills(workspace?: string): ResearchSkill[] {
  const skills = [...BUILTIN_RESEARCH_SKILLS]
  if (workspace) {
    const dir = customSkillsDir(workspace)
    try {
      for (const entry of fs.readdirSync(dir)) {
        if (!entry.endsWith('.md')) continue
        const skill = parseCustomSkill(path.join(dir, entry))
        if (skill) skills.push(skill)
      }
    } catch {}
  }
  return skills
}

export function skillPackForPreset(presetId: string | null | undefined): string {
  const profile = getResearchProfileByPresetId(presetId)
  const skills = listResearchSkills().filter((skill) => profile.defaultSkills.includes(skill.id))
  if (skills.length === 0) return ''
  return [
    '## Profile Skills (load just-in-time when relevant)',
    ...skills.map((s) => `- ${s.id}: ${s.description}. Tools: ${s.requiredTools.join(', ')}`),
    'Call `load_research_skill` when you need the full workflow instructions for a skill.',
  ].join('\n')
}

export function loadResearchSkill(id: string, workspace?: string): string {
  const skill = listResearchSkills(workspace).find((s) => s.id === id || s.name.toLowerCase() === String(id).toLowerCase())
  if (!skill) return `Error: research skill "${id}" not found.`
  return [
    `# Skill: ${skill.name}`,
    `Domain: ${skill.domain}`,
    `Description: ${skill.description}`,
    `Required tools: ${skill.requiredTools.join(', ') || 'none'}`,
    '',
    skill.prompt,
  ].join('\n')
}

export function recommendSkills(query: string, presetId?: string | null, workspace?: string): ResearchSkill[] {
  const q = String(query || '').toLowerCase()
  const profile = getResearchProfileByPresetId(presetId)
  return listResearchSkills(workspace)
    .filter((skill) => profile.defaultSkills.includes(skill.id) || skill.triggers.some((t) => q.includes(t.toLowerCase())))
    .slice(0, 6)
}
