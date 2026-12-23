/// <reference types="vite/client" />

interface ElectronAPI {
  getStatus(): Promise<import('../electron/types').AppStatus>
  detectResources(): Promise<import('../electron/types').SystemResources>
  getModelVariants(
    override?: Pick<import('../electron/config').AppConfig, 'gpuMode' | 'gpuIndex'>
  ): Promise<import('../electron/types').ModelVariantInfo[]>
  getModelFamilies(): Promise<import('../electron/types').ModelFamily[]>
  getWebSearchStatus(
    override?: Pick<import('../electron/config').AppConfig, 'webSearchProvider' | 'searxngBaseUrl'>
  ): Promise<import('../electron/types').WebSearchStatus>
  ensureWebSearch(
    override?: Pick<import('../electron/config').AppConfig, 'webSearchProvider' | 'searxngBaseUrl'>
  ): Promise<import('../electron/types').WebSearchStatus>
  selectModelVariant(quant: string): Promise<void>
  getConfig(): Promise<import('../electron/config').AppConfig>
  saveConfig(partial: Partial<import('../electron/config').AppConfig>): Promise<import('../electron/config').AppConfig>
  getTools(): Promise<import('../electron/types').ToolInfo[]>
  saveCustomTool(tool: import('../electron/config').CustomTool): Promise<import('../electron/config').CustomTool[]>
  deleteCustomTool(toolId: string): Promise<import('../electron/config').CustomTool[]>
  listPrompts(): Promise<PromptListItem[]>
  savePrompt(id: string, text: string | null): Promise<PromptListItem[]>
  resetPrompt(id: string): Promise<PromptListItem[]>
  resetAllPrompts(): Promise<PromptListItem[]>
  openPromptsDir(): Promise<string>
  resetAllDefaults(): Promise<void>
  restartServer(): Promise<{ requestedCtx: number; actualCtx: number } | void>
  autoSetup(): Promise<void>
  downloadModel(): Promise<string>
  ensureLlama(): Promise<void>
  getLlamaInfo(checkLatest?: boolean): Promise<{ variant: string | null; tag: string | null; installed: boolean; backend: 'cuda' | 'vulkan' | 'metal' | 'cpu'; cpuFallbackDespiteGpu: boolean; latestTag: string | null; updateAvailable: boolean }>
  updateLlama(target?: 'cuda'): Promise<{ previousTag: string | null; tag: string | null; variant?: string | null; updated: boolean; restarted: boolean; wasRunning: boolean }>
  startServer(): Promise<void>
  stopServer(): Promise<void>
  sendMessage(msg: string, workspace: string, sessionId?: string, requestId?: string): Promise<string>
  getProjectSettings(workspace: string): Promise<{ instructionFile: string; instructions: string; settings: string }>
  saveProjectSettings(workspace: string, instructions: string, settings: string): Promise<{ instructionFile: string; instructions: string; settings: string }>
  resetAgent(workspace: string): Promise<void>
  cancelAgent(workspace: string, sessionId: string): Promise<void>
  listAgentRuns(): Promise<import('../electron/types').DesktopRunSnapshot[]>
  setWorkspace(ws: string): Promise<void>
  getRecentWorkspaces(): Promise<string[]>
  pickDirectory(): Promise<string | null>
  listFiles(workspace: string, dirPath?: string): Promise<import('../electron/types').FileTreeEntry[]>
  getGitStatus(workspace: string): Promise<import('../electron/git').GitStatus>
  getGitNumstat(workspace: string): Promise<import('../electron/git').GitNumstatEntry[]>
  getGitFileAtHead(workspace: string, relativePath: string): Promise<string | null>
  readFileContent(filePath: string): Promise<{ content: string; size: number; lines: number }>
  importChatFiles(workspace: string, files: File[]): Promise<import('../electron/chat-attachments').ImportedFile[]>
  prepareChatAttachments(workspace: string, paths: string[]): Promise<import('../electron/chat-attachments').ChatAttachmentResult[]>
  readFileDataUrl(filePath: string): Promise<{ dataUrl: string | null; size: number; mime: string; tooLarge: boolean }>
  openPath(targetPath: string): Promise<string>
  writeFile(filePath: string, content: string): Promise<void>
  tsGetDefinition(workspacePath: string, filePath: string, fileContent: string, line: number, column: number): Promise<{ path: string; startLine: number; startColumn: number; endLine: number; endColumn: number } | null>
  tsGetHover(workspacePath: string, filePath: string, fileContent: string, line: number, column: number): Promise<{ contents: string } | null>
  tsGetCompletions(workspacePath: string, filePath: string, fileContent: string, line: number, column: number): Promise<{ label: string; kind: number; insertText?: string; detail?: string }[]>
  tsGetDiagnostics(workspacePath: string, filePath: string, fileContent?: string): Promise<{ line: number; column: number; message: string; severity: 'error' | 'warning' }[]>
  pyResolveModule(workspacePath: string, moduleName: string): Promise<string | null>
  respondApproval(approvalId: string, approved: boolean): void

  // Session management (workspace-scoped)
  createSession(workspace: string): Promise<string>
  switchSession(workspace: string, id: string): Promise<boolean>
  listSessions(workspace: string): Promise<import('../electron/agent').SessionInfo[]>
  deleteSession(workspace: string, id: string): Promise<void>
  renameSession(workspace: string, id: string, title: string): Promise<void>
  getActiveSessionId(workspace: string): Promise<string | null>
  saveUiMessages(workspace: string, id: string, msgs: any[]): Promise<void>
  getUiMessages(workspace: string, id: string): Promise<any[]>

  onAgentEvent(cb: (event: import('../electron/types').AgentEvent) => void): () => void
  onDownloadProgress(cb: (progress: import('../electron/types').DownloadProgress) => void): () => void
  onWebSearchProgress?(cb: (status: import('../electron/types').WebSearchStatus) => void): () => void
  onBuildStatus(cb: (status: string) => void): () => void
  onMenuAction(cb: (action: string, payload?: unknown) => void): () => void
  onWorkspaceFilesChanged(cb: () => void): () => void

  // Window controls
  winMinimize(): void
  winMaximize(): void
  winClose(): void
  winIsMaximized(): Promise<boolean>

  // File operations
  createFile(filePath: string): Promise<void>
  createDirectory(dirPath: string): Promise<void>
  renameFile(oldPath: string, newPath: string): Promise<void>
  deletePath(targetPath: string): Promise<void>
  copyToClipboard(text: string): Promise<void>
  openExternalUrl(url: string): Promise<void>
  revealInExplorer(targetPath: string): Promise<void>
  openInTerminalPath(dirPath: string): Promise<string>

  // Research features
  getSessionSources(workspace: string, sessionId: string): Promise<import('../electron/sources').Source[]>
  enqueueAgentInput(workspace: string, sessionId: string, text: string, mode: 'steer' | 'followup', id: string): Promise<string>
  getAgentTask(workspace: string, sessionId: string): Promise<import('../electron/task-state').AgentTask | null>
  getAgentRecovery(workspace: string, sessionId: string): Promise<{ active: { id: string; recovering: boolean; actions: import('../electron/durable-run').JournalAction[] } | null; inbox: import('../electron/durable-run').InboxMessage[]; acceptedInputIds: string[]; canReview: boolean }>
  resolveAgentAction(workspace: string, sessionId: string, id: string, status: 'completed' | 'not_executed', explanation: string): Promise<void>
  removeAgentInput(workspace: string, sessionId: string, id: string): Promise<void>
  getResearchPlan(workspace: string, outputDir?: string): Promise<{ items: { text: string; done: boolean; line: number }[]; progress: { total: number; done: number; pct: number } }>
  getResearchProfiles(): Promise<import('../research-profiles').ResearchProfile[]>
  getResearchDashboard(workspace: string, outputDir?: string): Promise<{
    profile: import('../research-profiles').ResearchProfile
    run: {
      outputDir: string
      partialReport?: boolean
      reportPath: string
      reportReady: boolean
      topic: string | null
      state: string
      lastTool: string | null
      updatedAt: number
      downgradedGates: string[]
      gates: Array<{ gate: string; score: number; downgraded: boolean; failing: boolean }>
    } | null
    plan: { total: number; done: number; pct: number }
    planItems?: Array<{ id: string; text: string; done: boolean; level: number }>
    corpus: { total: number; primary: number; selected: number; rejected: number; needsReview: number; queuedFullText: number; read: number; failed: number; withDoi: number; withArxiv: number; selectedRead: number; highPriority: number; highPriorityRead: number }
    selectedSources?: import('../electron/types').CorpusSelectionItem[]
    evidence: { total: number; supported: number; contested: number; unsupported: number; needsReview: number; withCorpus?: number; withQuotes?: number }
    quality?: { blockers: string[] }
    ideas: number
    index: { chunks: number; docs: number; hasVectors: boolean }
  }>
  getRunGraph(workspace: string, outputDir?: string): Promise<RunGraphData | null>
  inferResearchRequest(payload: {
    message: string
    draft: any
    appLanguage: 'ru' | 'en'
    profiles: Array<{ id: string; label: string; domain: string }>
  }): Promise<{ patch?: any; error?: string }>
  setResearchSourceIncluded(workspace: string, outputDir: string, id: string, included: boolean): Promise<{ ok: boolean; selected: number }>
  getResearchSourceSelection(workspace: string, outputDir: string): Promise<import('../electron/types').CorpusSelectionItem[]>
  listResearchArtifacts(workspace: string, outputDir?: string): Promise<Array<{ relPath: string; size: number; mtime: number; kind: string }>>
  listResearchRuns(workspace: string): Promise<Array<{
    outputDir: string; dirName: string; topic: string; createdAt: number; mtime: number;
    hasReport: boolean; partialReport?: boolean; reportPath: string; reportSize: number; reportMtime: number;
    corpusTotal: number; corpusSelected: number; evidenceTotal: number; planTotal: number; planDone: number; blockers: number;
  }>>
  deleteResearchRun(workspace: string, outputDir: string): Promise<{ ok: boolean; error?: string }>
  embedStatus(): Promise<{ isRunning: boolean; modelDownloaded: boolean; modelPath: string | null; defaultModelPath: string; apiUrl: string }>
  embedDownloadModel(): Promise<{ ok: boolean; path?: string; error?: string }>
  embedStart(modelPath?: string): Promise<{ ok: boolean; error?: string; log?: string }>
  embedStop(): Promise<{ ok: boolean }>
  onEmbedDownloadProgress(cb: (pct: number) => void): () => void
  knowledgeIndexStats(workspace: string): Promise<{ chunks: number; docs: number; hasVectors: boolean }>
  knowledgeIndexRebuild(workspace: string): Promise<{ ok: boolean; chunks?: number; error?: string }>
  onKnowledgeIndexProgress(cb: (progress: { done: number; total: number }) => void): () => void

  // Terminal
  terminalCreate(cwd: string): Promise<string>
  terminalInput(id: string, data: string): void
  terminalResize(id: string, cols: number, rows: number): void
  terminalKill(id: string): void
  onTerminalData(cb: (id: string, data: string) => void): () => void
  onTerminalExit(cb: (id: string, exitCode: number) => void): () => void
}

declare global {
  interface RunGraphData {
    id: string
    outputDir: string
    topic: string | null
    state: 'INIT' | 'PLANNED' | 'CORPUS_READY' | 'READING' | 'EVIDENCE' | 'GATES_PENDING' | 'GATES_FAILED' | 'GATES_PASSED' | 'REPORT_READY' | 'BLOCKED'
    lastTool: string | null
    updatedAt: number
    transitions: Array<{ at: number; from: string; to: string; event: string; tool?: string }>
    gateFailures: Array<{ gate: string; blockers: string[]; repairTools: string[] }>
    gates: Array<{ gate: string; score: number; attempts: number; downgraded: boolean; failing: boolean }>
    downgradedGates: string[]
  }
  interface PromptListItem {
    id: string
    group: string
    title: string
    description: string
    placeholders: string[]
    source: 'user' | 'default'
    overridden: boolean
    text: string
    defaultText: string
  }
  interface Window {
    api: ElectronAPI
  }
}

export {}
