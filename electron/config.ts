import { DEFAULT_QUANT } from '../model-selection'
import { appDataRoot } from './data-dir'
import fs from 'fs'
import path from 'path'
import os from 'os'
import type { GpuMode } from './types'
import type { ResearchPresetId } from '../research-presets'
import type { ReasoningEffort } from './inference-options'
import { AsyncLocalStorage } from 'node:async_hooks'

export type WebSearchProvider = 'disabled' | 'native-searxng' | 'managed-searxng' | 'custom-searxng'
export type AppLanguage = 'ru' | 'en'
/**
 * Qwen3.8 exposes two generation regimes with different author-recommended sampling settings:
 *  - 'thinking'  — the model emits a <think> reasoning trace first (best for research/agentic work).
 *  - 'instruct'  — non-thinking, direct answers (faster, uses a presence penalty to curb repetition).
 * The concrete sampling parameters for each mode live in electron/agent.ts (GENERATION_PRESETS).
 */
export type GenerationMode = 'thinking' | 'instruct'

export interface CustomTool {
  id: string
  name: string
  description: string
  command: string
  parameters: { name: string; description: string; required: boolean }[]
  enabled: boolean
}

export interface AppConfig {
  /** Per-run hint from the live server, never persisted by the launcher. */
  diskBackedInference?: boolean
  /** Managed research and small-context chats: defer unrelated schemas until discovered. */
  phaseToolLoadouts: boolean
  lastQuant: string
  ctxSize: number | null
  modelSelectionMode: 'auto' | 'manual'
  contextSelectionMode: 'auto' | 'manual'
  qwen4SaveVram: boolean
  gpuMode: GpuMode
  gpuIndex: number | null
  selectedPreset: ResearchPresetId
  externalLinksEnabled: boolean
  webSearchProvider: WebSearchProvider
  searxngBaseUrl: string | null
  appLanguage: AppLanguage
  customTools: CustomTool[]
  systemPrompt: string | null
  summarizePrompt: string | null
  maxIterations: number
  temperature: number
  /**
   * Sampling regime for the model's main responses (Qwen3.8 thinking vs instruct). Drives the full
   * recommended sampling set (temperature/top_p/top_k/min_p/penalties) and toggles the chat
   * template's reasoning trace. See GENERATION_PRESETS in electron/agent.ts.
   */
  generationMode: GenerationMode
  reasoningEffort: ReasoningEffort
  cudaGraphs: 'auto' | 'on' | 'off'
  inferenceUbatch: number | null
  speculativeDraftUbatch: number | null
  speculativeDraftCache: 'f16' | 'q8_0'
  speculativeDecoding: 'off' | 'mtp' | 'dflash2' | 'ngram'
  speculativeDraftTokens: number
  dflashDraftTokens: number
  speculativeDraftModelPath: string | null
  idleTimeoutSec: number
  maxEmptyRetries: number
  /** @deprecated use approvalForFileOps/approvalForCommands */
  approvalRequired?: boolean
  /** Ask before write_file, edit_file, append_file, delete_file, create_directory */
  approvalForFileOps: boolean
  /** Ask before execute_command */
  approvalForCommands: boolean
  /** Ask the user to approve a generated research plan before sub-agents execute it. */
  approvalForPlans: boolean
  /** Automatically call verify_sources before generate_report. */
  autoVerifyBeforeReport: boolean
  /** Supervisor inserts a self-reflect nudge every N iterations (deep-research preset). */
  supervisorAutoReflectEvery: number
  /** Enable embedding server for hybrid recall/search_knowledge. */
  embedEnabled: boolean
  /** Path to GGUF embedding model (defaults to bge-m3 in app data dir). */
  embedModelPath: string | null
  /** Optional polite-pool email for Crossref API. */
  crossrefMailto: string | null
  /** Optional API key for Semantic Scholar. */
  semanticScholarApiKey: string | null
  /**
   * Wall-clock budget (seconds) for the language-agnostic LLM relevance/screening pass over the
   * corpus. Higher = more sources scored by the LLM (better cross-language precision) but slower
   * research runs on a slow GPU; lower = faster but more items fall back to the lexical heuristic.
   */
  semanticScreeningBudgetSec: number
  /**
   * Max size (in tokens) of the transient research working-set "tail" appended to every LLM call.
   * It is rebuilt from disk each turn and can never be prefix-cached, so its full length is
   * re-prefilled every turn — the dominant per-turn latency on large contexts. Higher = the model
   * sees more live corpus/coverage detail per turn (fewer follow-up reload calls) but slower;
   * lower = faster turns, model pulls detail on demand via list_selected_corpus / list_evidence.
   */
  researchTailMaxTokens: number
}

const DEFAULT_CONFIG: AppConfig = {
  phaseToolLoadouts: true,
  lastQuant: DEFAULT_QUANT,
  ctxSize: null,
  modelSelectionMode: 'auto',
  contextSelectionMode: 'auto',
  qwen4SaveVram: false,
  gpuMode: 'single',
  gpuIndex: null,
  selectedPreset: 'universal',
  externalLinksEnabled: true,
  webSearchProvider: 'native-searxng',
  searxngBaseUrl: null,
  appLanguage: 'ru',
  customTools: [],
  systemPrompt: null,
  summarizePrompt: null,
  maxIterations: 200,
  temperature: 0.3,
  generationMode: 'thinking',
  reasoningEffort: 'default',
  cudaGraphs: 'auto',
  inferenceUbatch: null,
  speculativeDraftUbatch: null,
  speculativeDraftCache: 'f16',
  speculativeDecoding: 'off',
  speculativeDraftTokens: 2,
  dflashDraftTokens: 7,
  speculativeDraftModelPath: null,
  idleTimeoutSec: 60,
  maxEmptyRetries: 3,
  approvalForFileOps: false,
  approvalForCommands: false,
  approvalForPlans: false,
  autoVerifyBeforeReport: false,
  supervisorAutoReflectEvery: 0,
  embedEnabled: false,
  embedModelPath: null,
  crossrefMailto: null,
  semanticScholarApiKey: null,
  semanticScreeningBudgetSec: 240,
  researchTailMaxTokens: 12000,
}

export function resetToDefaults(): AppConfig {
  const fresh = { ...DEFAULT_CONFIG, customTools: [] }
  const dir = path.dirname(configPath())
  fs.mkdirSync(dir, { recursive: true })
  fs.writeFileSync(configPath(), JSON.stringify(fresh, null, 2))
  cached = fresh
  return fresh
}

function configPath(): string {
  return path.join(appDataRoot(), 'config.json')
}

let cached: AppConfig | null = null
const runConfig = new AsyncLocalStorage<AppConfig>()

/** Tools and auxiliary model calls see their run's snapshot, never another run's settings. */
export function withRunConfig<T>(snapshot: AppConfig, operation: () => T): T {
  return runConfig.run(structuredClone({ ...DEFAULT_CONFIG, ...snapshot }), operation)
}

export function currentRunConfig(): AppConfig | undefined { return runConfig.getStore() }

export function load(): AppConfig {
  const scoped = runConfig.getStore()
  if (scoped) return scoped
  if (cached) return cached
  try {
    const raw = fs.readFileSync(configPath(), 'utf-8')
    const parsed = JSON.parse(raw)
    const loaded = { ...DEFAULT_CONFIG, ...parsed }
    // Existing installations have already chosen/downloaded a model. Keep that
    // choice; only a genuinely fresh configuration starts in automatic mode.
    if (!['auto','manual'].includes(parsed.modelSelectionMode)) loaded.modelSelectionMode = parsed.lastQuant ? 'manual' : 'auto'
    if (!['auto','manual'].includes(parsed.contextSelectionMode)) loaded.contextSelectionMode = parsed.ctxSize > 0 ? 'manual' : 'auto'
    // Older profiles predate the search switch. Keep their previous behavior.
    if (parsed.webSearchProvider == null) {
      loaded.webSearchProvider = parsed.searxngBaseUrl ? 'custom-searxng' : 'disabled'
    }
    // Existing profiles need explicit opt-out. Missing or malformed values fail closed.
    loaded.approvalForFileOps = (parsed.approvalForFileOps ?? parsed.approvalRequired) !== false
    loaded.approvalForCommands = (parsed.approvalForCommands ?? parsed.approvalRequired) !== false
    if (parsed.lastQuant === 'UD-Q4_K_XL') loaded.lastQuant = 'UD-Q3_K_XL'
    if (parsed.lastQuant === '36-UD-Q4_K_XL') loaded.lastQuant = '36-UD-Q3_K_XL'
    cached = loaded
    return loaded
  } catch (error: any) {
    cached = error?.code === 'ENOENT' ? { ...DEFAULT_CONFIG }
      : { ...DEFAULT_CONFIG, webSearchProvider:'disabled', approvalForCommands:true, approvalForFileOps:true }
    return cached!
  }
}

export function save(partial: Partial<AppConfig>): AppConfig {
  const current = load()
  const updated = { ...current, ...partial }
  const dir = path.dirname(configPath())
  fs.mkdirSync(dir, { recursive: true })
  fs.writeFileSync(configPath(), JSON.stringify(updated, null, 2))
  cached = updated
  return updated
}

export function get<K extends keyof AppConfig>(key: K): AppConfig[K] {
  return load()[key]
}

/**
 * Replace the in-memory config cache with a known-fresh snapshot WITHOUT touching disk.
 * The agent runs in a long-lived worker thread that caches config on first load and reuses it
 * across runs; a setting changed mid-session (e.g. semanticScreeningBudgetSec) never reached the
 * worker's module-level `cfg.*` reads. main.ts already ships the current config in each run's
 * payload — calling this with that snapshot at run start makes every `cfg.get()`/`cfg.load()` in
 * the worker (semantic budget, mailto, language, …) reflect the user's latest settings.
 */
export function hydrateCache(next: AppConfig): void {
  cached = { ...DEFAULT_CONFIG, ...next }
}

export function set<K extends keyof AppConfig>(key: K, value: AppConfig[K]): void {
  save({ [key]: value })
}
