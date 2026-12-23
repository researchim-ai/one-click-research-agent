export interface GpuInfo {
  index: number
  name: string
  vramTotalMb: number
  vramFreeMb: number
  backend?: 'cuda' | 'vulkan' | 'metal'
  sharedMemory?: boolean
  memoryType?: 'dedicated' | 'unified' | 'unknown'
}

export type GpuMode = 'single' | 'split'

export interface SystemResources {
  gpus: GpuInfo[]
  cpuModel: string
  cpuCores: number
  cpuThreads: number
  ramTotalMb: number
  ramAvailableMb: number
  cudaAvailable: boolean
  cudaVersion: string | null
  hasAmdGpu: boolean
  hasVulkanGpu?: boolean
  hasNvidiaGpu?: boolean
  totalVramMb: number
  platform: NodeJS.Platform
  arch: string
}

export interface BinarySelection {
  primary: string
  fallbacks: string[]
  needsCudart: boolean
}

export interface ServerLaunchArgs {
  diskBacked?: boolean
  nGpuLayers: number
  ctxSize: number
  threads: number
  tensorSplit: string | null
  flashAttn: boolean
  cacheTypeK: string
  cacheTypeV: string
}

export interface DownloadProgress {
  downloadedMb: number
  totalMb: number
  percent: number
  status: string
}

export interface CorpusSelectionItem {
  id: string
  title: string
  year?: number
  url: string
  publicationType?: string
  subQuestions?: string[]
  included: boolean
}

export interface CorpusSelectionPayload {
  /** The run directory this selection belongs to (passed back when toggling). */
  outputDir: string
  screened?: number
  minimum?: number
  items: CorpusSelectionItem[]
}

export interface PlanCheckpoint {
  intro: string
  items: Array<{ id: string; text: string; done: boolean; level: number }>
}

export interface AgentEvent {
  planCheckpoint?: PlanCheckpoint
  runId?: string
  sessionId?: string
  workspace?: string
  type: 'job_update' | 'command_progress' | 'run_finished' | 'task_state' | 'status' | 'thinking' | 'tool_call' | 'tool_result' | 'tool_outcome' | 'tool_loadout' | 'inbox' | 'inbox_applied' | 'response' | 'error' | 'command_approval' | 'context_usage' | 'new_turn' | 'tool_streaming' | 'stream_stats' | 'open_file' | 'agent_activity' | 'corpus_selection'
  content?: string
  name?: string
  args?: Record<string, unknown>
  result?: string
  task?: import('./task-state').AgentTask
  job?: import('./managed-jobs').JobSnapshot
  commandProgress?: import('./command-runner').CommandProgress
  searchDisposition?: import('./search-dispatch').SearchDisposition
  toolOutcome?: import('./tool-registry').ToolResult
  toolLoadout?: { phase: string; activeTools: string[]; deferredCount: number; schemaBytes: number }
  inbox?: import('./durable-run').InboxMessage[]
  done?: boolean
  approvalId?: string
  toolStreamPath?: string
  toolStreamContent?: string
  filePath?: string
  contextUsage?: {
    usedTokens: number
    budgetTokens: number
    maxContextTokens: number
    percent: number
  }
  /** Tokens per second from last completed stream (emitted after each LLM response). */
  tokensPerSecond?: number
  prefill?: { tokens: number; ms: number; cached?: number }
  /** Live agent phase for the activity bar (session load, GPU inference, tools, etc.). */
  activity?: AgentActivity
  /** Non-blocking corpus selection review (emitted after screen_corpus). */
  corpusSelection?: CorpusSelectionPayload
}

export type AgentActivityPhase =
  | 'starting'
  | 'session_save'
  | 'session_load'
  | 'resume_checkpoint'
  | 'context_compress'
  | 'llm_queue'
  | 'llm_generate'
  | 'tool_exec'
  | 'done'

export interface AgentActivity {
  phase: AgentActivityPhase
  label: string
  detail?: string
}

export interface AppStatus {
  serverRunning: boolean
  modelDownloaded: boolean
  modelPath: string | null
  llamaReady: boolean
  serverHealth: { status: string }
}

export interface FileTreeEntry {
  name: string
  path: string
  isDir: boolean
  children?: FileTreeEntry[]
}

export interface ModelVariant {
  quant: string
  bits: number
  label: string
  sizeMb: number
  quality: number
  repoId?: string
  family: string
}

export interface ModelFamily {
  id: string
  label: string
  description: string
  repoId: string
  defaultQuant: string
  filenameTag: string
  recommended?: boolean
}

export type PagingStatus = 'pending' | 'ready' | 'unsupported' | 'no-device' | 'cpu' | 'metal' | 'vulkan'

export interface ModelVariantInfo extends ModelVariant {
  pagingStatus?: PagingStatus
  fits: boolean
  /** Maximum automatic context with serving memory reserves, including offload. */
  maxCtx: number
  /** Maximum offered by the context selector; uses the same memory reserves. */
  selectableMaxCtx: number
  diskContext?: number
  compactCuda?: boolean
  fullGpuMaxCtx: number
  mode: 'cpu' | 'hybrid' | 'full_gpu'
  recommended: boolean
}

export interface ToolInfo {
  name: string
  description: string
  builtin: boolean
  enabled: boolean
  id?: string
  command?: string
  parameters?: { name: string; description: string; required: boolean }[]
}

export interface WebSearchStatus {
  nativePhase?: import('./native-search').NativeSearchPhase
  pythonVersion?: string
  provider: import('./config').WebSearchProvider
  dockerAvailable: boolean
  customUrlConfigured: boolean
  effectiveBaseUrl: string | null
  healthy: boolean
  detail: string
}

export interface DesktopRunSnapshot {
  workspace: string; sessionId: string; runId?: string; startedAt?: number; activity?: AgentActivity; pendingApprovals?: AgentEvent[]
}
