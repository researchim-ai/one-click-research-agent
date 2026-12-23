import { serviceFetch } from './service-http'
import { effectiveContextSize } from './context-limit'
import { loadProjectContract } from './project-contract'
import { commandDirectory } from './project-command-checks'
export { validateTaskLanguage, taskAnswerLanguageIssue } from './task-language'
import fs from 'fs'
import { writeFileAtomic } from './atomic-file'
import { appDataRoot } from './data-dir'
import { RecoveryRequiredError, inspectAgentJournal } from './durable-run'
import path from 'path'
import { AgentEngine, type AgentBridge, type Session } from './agent'
import { load, type AppConfig } from './config'
import { readGGUFMetadata, deriveArchInfo } from './gguf'
import type { AgentEvent } from './types'
import { executeTool, executeToolAsync, isAsyncTool } from './tools'
import { withLlmEndpoint } from './llm-endpoint'

export { readGGUFMetadata, deriveArchInfo }
export { readGGUFHeader } from './gguf'
export { readQwen4MemoryProfile } from './model-memory'
export { detect, applyGpuPreferences, computeOptimalArgs, loadModelArch } from './resources'
export { AgentEngine } from './agent'
export { beginTask, updateTask, verifyTask, recheckTask, taskGaps } from './task-state'
export type { AgentTask, TaskCheck } from './task-state'
export { inspectAgentJournal, resolveAgentAction } from './durable-run'
export { renderPrompt, listPrompts } from './prompts'
export { hasGroundedSynthesisCitations, parseGroundedSynthesis, restoreSynthesisCitationLinks } from './report-grounding'
export { buildResearchIntakeRequestBody, parseInferredResearchPatch } from './research-intake-parse'
export { watchGpuSafety, classifyGpuFault, assertStableGpuLaunch } from './gpu-safety'

/** Direct production-tool entry point for integration fixtures. No UI or approval bridge. */
export function runHeadlessTool(name: string, args: Record<string, any>, workspace: string, apiUrl: string) {
  return withLlmEndpoint(apiUrl, () => isAsyncTool(name)
    ? executeToolAsync(name, args, workspace, { apiUrl })
    : Promise.resolve(executeTool(name, args, workspace)))
}

export interface HeadlessOptions {
  /** Optional lower context budget for matched training/evaluation rollouts. */
  contextLimit?: number
  protocol?: 'auto' | 'general' | 'research'
  workspace: string
  message: string
  apiUrl: string
  outputDir: string
  timeoutMs?: number
  config?: Partial<AppConfig>
  /** In-process harness override. Never loaded from model or config JSON. */
  approvalPolicy?: (tool: string, args: Record<string, any>) => boolean
  approvalGuidance?: string
  allowFileWrites?: boolean
  allowCommands?: boolean
  allowProjectCommands?: boolean
  allowWebSearch?: boolean
  sessionPath?: string
}

/** Uses the production runAgent loop and production tools, with no Electron/UI. */
export async function runHeadless(options: HeadlessOptions) {
  const workspace = path.resolve(options.workspace)
  if (!fs.statSync(workspace).isDirectory()) throw new Error('Workspace must be a directory')
  let projectCommands: ReturnType<typeof loadProjectContract>['gates'] = []
  const output = path.resolve(options.outputDir)
  fs.mkdirSync(output, { recursive: true })
  const apiUrl = options.apiUrl.replace(/\/$/, '')
  const propsResponse = await serviceFetch(`${apiUrl}/props`, { signal: AbortSignal.timeout(10000) })
  if (!propsResponse.ok) throw new Error(`llama-server /props: HTTP ${propsResponse.status}`)
  const props: any = await propsResponse.json()
  let ctxSize = effectiveContextSize(props.default_generation_settings?.n_ctx ?? props.n_ctx, options.contextLimit)
  const config: AppConfig = { ...load(), ...options.config,
    approvalForFileOps: true, approvalForCommands: true, customTools: [],
    webSearchProvider: options.allowWebSearch ? (options.config?.webSearchProvider ?? 'native-searxng') : 'disabled',
    searxngBaseUrl: options.allowWebSearch ? (options.config?.searxngBaseUrl ?? null) : null,
  }
  let session: Session = { id: `headless-${Date.now()}`, title: 'Новый чат', messages: [], uiMessages: [],
    projectContextAdded: false, createdAt: Date.now(), updatedAt: Date.now(), researchOutputDir: null }
  if (options.sessionPath) {
    const saved = JSON.parse(fs.readFileSync(options.sessionPath, 'utf8'))
    if (!saved.id || !Array.isArray(saved.messages)) throw new Error('Invalid saved session')
    session = saved
  }
  const events: AgentEvent[] = []
  const eventsPath = path.join(output, 'events.jsonl')
  fs.writeFileSync(eventsPath, '')
  let canceled = false
  const bridge: AgentBridge = {
    executionGuidance: options.approvalGuidance ?? `File writes: ${options.allowFileWrites ? 'authorized' : 'not authorized'}. ` + (options.allowCommands
      ? 'Commands are authorized subject to project policy.' : options.allowProjectCommands
      ? 'Only exact command_succeeded project gate commands are authorized. Send command exactly as declared; use working_directory separately. Do not add cd, echo, redirections or shell operators. execute_command already captures exit status, stdout and stderr.'
      : 'Commands are not authorized. Do not request them repeatedly.'),
    emit(event) { events.push(event); fs.appendFileSync(eventsPath, JSON.stringify(event) + '\n') },
    async requestApproval(name, args) {
      if (options.approvalPolicy) return options.approvalPolicy(name, args)
      if (['execute_command','start_job'].includes(name) && options.allowProjectCommands === true && projectCommands.some(g => g.command === args.command && commandDirectory(workspace,g.cwd) === commandDirectory(workspace,args.working_directory))) return true
      return (options.allowCommands === true && ['execute_command','start_job'].includes(name)) || options.allowFileWrites === true && ['write_file', 'edit_file', 'append_file', 'create_directory', 'apply_patch', 'project_memory'].includes(name)
    },
    approvalDenialReason(name) {
      if (options.approvalPolicy) return "Action denied. " + (options.approvalGuidance ?? "Follow the harness policy.")
      if (['execute_command','start_job'].includes(name) && options.allowProjectCommands) return 'Headless authorization denied this command. Only these exact project commands are allowed: '
        + JSON.stringify(projectCommands.map(g => ({ command: g.command, working_directory: g.cwd || '.' })))
        + '. Send the command exactly, without cd, redirections, echo or shell operators. Use working_directory separately. The denied command did not run; do not retry it unchanged.'
      return `Headless authorization denied ${name}; the action did not run. File writes require --allow-file-writes; commands require --allow-commands or an exact project gate command with --allow-project-commands. Do not retry unchanged.`
    },
    getConfig: () => config,
    getSession: () => session,
    saveSession(next) {
      next.engineStateDir = appDataRoot()
      session = next
      const target = path.join(output, 'session.json')
      writeFileAtomic(target, JSON.stringify(next, null, 2))
    },
    getApiUrl: () => apiUrl,
    getCtxSize: () => ctxSize,
    setCtxSize: (n) => { ctxSize = effectiveContextSize(n, options.contextLimit) },
    async queryActualCtxSize() {
      const r = await serviceFetch(`${apiUrl}/props`, { signal: AbortSignal.timeout(5000) })
      if (!r.ok) throw new Error(`props: HTTP ${r.status}`)
      const p: any = await r.json()
      const n = p.default_generation_settings?.n_ctx ?? p.n_ctx
      if (Number.isInteger(n) && n > 0) ctxSize = effectiveContextSize(n, options.contextLimit)
    },
    isCancelRequested: () => canceled,
    notifyWorkspaceChanged() {},
  }
  const started = Date.now()
  const engine = new AgentEngine(bridge)
  const timeoutMs = options.timeoutMs ?? 180000
  let cancelReason: 'timeout' | 'signal' | undefined
  const cancel = (reason: 'timeout' | 'signal') => {
    if (canceled) return
    cancelReason = reason
    canceled = true
    engine.cancel()
  }
  const timer = setTimeout(() => cancel('timeout'), timeoutMs)
  const onSignal = () => cancel('signal')
  process.once('SIGINT', onSignal)
  process.once('SIGTERM', onSignal)
  try {
    let response: string
    let recoveryRequired = false
    try {
      if (options.allowProjectCommands) projectCommands = loadProjectContract(workspace).gates.filter(g => g.kind === 'command_succeeded')
      response = await engine.run(options.message, workspace, { protocol: options.protocol })
    }
    catch (error: any) {
      recoveryRequired = error instanceof RecoveryRequiredError
      response = `Error: ${error.message ?? error}`
      bridge.emit({ type: 'error', content: response })
    }
    const errors = events.filter((e) => e.type === 'error')
    const status = recoveryRequired ? 'recovery_required' : canceled ? 'canceled' : errors.length || /^Error:/.test(response) ? 'failed'
      : response.includes('Reached maximum iterations. Stopping.') ? 'iteration_limit'
      : session.task?.status === 'blocked' ? 'blocked' : session.task?.status === 'awaiting_input' ? 'awaiting_input' : 'completed'
    const result = { status, response, elapsedMs: Date.now() - started, canceled,
      ...(cancelReason && { cancelReason, timeoutMs }),
      toolCalls: events.filter((e) => e.type === 'tool_call'),
      toolResults: events.filter((e) => e.type === 'tool_result'),
      errors, ctxSize, task: session.task, recovery: recoveryRequired ? inspectAgentJournal(workspace, session.id) : undefined }
    bridge.saveSession(session)
    fs.writeFileSync(path.join(output, 'result.json'), JSON.stringify(result, null, 2))
    return result
  } finally {
    clearTimeout(timer)
    process.removeListener('SIGINT', onSignal)
    process.removeListener('SIGTERM', onSignal)
  }
}
