import { OpenProjectButton } from './ProjectPicker'
import { ChatComposer } from './ChatComposer'
import { chatRows } from '../utils/tool-activity'
import { ToolActivity } from './ToolActivity'
import { useChatScroll } from '../hooks/useChatScroll'
import { ResearchPlanCard } from './ResearchPlanCard'
import { toolTitle } from '../utils/tool-presentation'
import { useRef, useEffect, useState, useCallback } from 'react'
import { MessageBubble } from './MessageBubble'
import { SourceSelectionCard } from './SourceSelectionCard'
import { AgentRecovery } from './AgentRecovery'
import { useChatDraft } from '../hooks/useChatDraft'
import { attachmentError, attachmentPrompt } from '../utils/chat-attachments'
import type { ChatMessage, QueuedMessage } from '../hooks/useAgent'

interface AttachedFile {
  path: string
  name: string
}

export interface CodeReference {
  filePath: string
  relativePath: string
  startLine: number
  endLine: number
  content: string
  language: string
}

interface ContextUsage {
  usedTokens: number
  budgetTokens: number
  maxContextTokens: number
  percent: number
}

import type { AgentActivity, SystemResources } from '../../electron/types'

interface Props {
  managedJobs?: import('../../electron/managed-jobs').JobSnapshot[]
  planReviewPending?: boolean
  messages: ChatMessage[]
  busy: boolean
  workspace: string
  onWorkspace?: (path: string) => void
  sessionId?: string | null
  onSend: (text: string, mode?: 'steer' | 'followup') => void | boolean | Promise<void | boolean>
  onCancel?: () => void
  onApproval?: (id: string, approved: boolean) => void
  codeRefs?: CodeReference[]
  onRemoveCodeRef?: (index: number) => void
  contextUsage?: ContextUsage | null
  agentActivity?: AgentActivity | null
  busyElapsedSec?: number
  tokensPerSecond?: number | null
  gpuResources?: SystemResources | null
  externalLinksEnabled?: boolean
  onOpenExternalLink?: (url: string) => void
  appLanguage?: 'ru' | 'en'
  onCitationClick?: (n: number) => void
  queuedMessages?: QueuedMessage[]
  onRemoveQueued?: (id: string) => void
  composeRequest?: { id: number; text?: string; target?: 'approval' }
}

export function Chat({
  planReviewPending,
  managedJobs = [],
  messages,
  busy,
  workspace,
  onWorkspace,
  sessionId,
  onSend,
  onCancel,
  onApproval,
  codeRefs = [],
  onRemoveCodeRef,
  contextUsage,
  agentActivity,
  busyElapsedSec = 0,
  tokensPerSecond,
  gpuResources,
  externalLinksEnabled = true,
  onOpenExternalLink,
  appLanguage = 'ru',
  onCitationClick,
  queuedMessages = [],
  onRemoveQueued,
  composeRequest,
}: Props) {
  const L = appLanguage === 'ru'
  const [draft, setDraft] = useChatDraft(workspace, sessionId)
  const { input, files: attachedFiles } = draft
  const setInput = (value: string | ((current: string) => string)) => setDraft(d => ({ ...d, input: typeof value === 'function' ? value(d.input) : value }))
  const setAttachedFiles = (value: AttachedFile[] | ((current: AttachedFile[]) => AttachedFile[])) => setDraft(d => ({ ...d, files: typeof value === 'function' ? value(d.files) : value }))
  const [preparing, setPreparing] = useState(false)
  const [importing, setImporting] = useState(false)
  const [dragging, setDragging] = useState(false)
  const dragDepth = useRef(0)
  const [sendError, setSendError] = useState('')
  const [expandedRef, setExpandedRef] = useState<number | null>(null)
  const { viewRef, messageListRef, paused, resume } = useChatScroll()
  const textareaRef = useRef<HTMLTextAreaElement>(null)
  const submittingRef = useRef(false)
  const mounted = useRef(true)
  useEffect(() => { mounted.current = true; return () => { mounted.current = false } }, [])
  useEffect(() => {
    if (!composeRequest) return
    if (composeRequest.text !== undefined) setDraft(d => ({ ...d, input: composeRequest.text! }))
    const approval = composeRequest.target === 'approval' ? messageListRef.current?.querySelector('[data-pending-approval]') : null
    if (approval) approval.scrollIntoView({ block: 'center', behavior: 'smooth' })
    else textareaRef.current?.focus()
  }, [composeRequest?.id])
  const activePlan = planReviewPending && !busy && workspace && sessionId
    ? messages.slice().reverse().find(m => m.role !== 'status')
    : undefined
  async function approvePlan() {
    if (submittingRef.current || !activePlan?.planCheckpoint) return
    submittingRef.current = true
    setPreparing(true)
    setSendError('')
    try {
      const accepted = await onSend(L ? 'Утверждаю план' : 'Approve the plan')
      if (accepted === false) throw new Error()
    } catch {
      if (mounted.current) setSendError(L ? 'Не удалось отправить подтверждение. Попробуйте ещё раз.' : 'Could not send approval. Please retry.')
    } finally {
      submittingRef.current = false
      if (mounted.current) setPreparing(false)
    }
  }

  const handleSend = useCallback(async (mode: 'steer' | 'followup') => {
    if (!workspace || sessionId === null || submittingRef.current) return
    if (!input.trim() && attachedFiles.length === 0 && codeRefs.length === 0) return
    submittingRef.current = true
    setPreparing(true); setSendError('')
    try {
    let fullMessage = input.trim()

    // Keep the user's task first; references are supporting context.
    if (codeRefs.length > 0) {
      const parts: string[] = []
      for (const ref of codeRefs) {
        parts.push(
          `[${ref.relativePath}:${ref.startLine}-${ref.endLine}]\n\`\`\`${ref.language}\n${ref.content}\n\`\`\``
        )
      }
      fullMessage += '\n\n' + parts.join('\n\n')
    }

    // Send verified references; tools read contents within their own limits.
    if (attachedFiles.length > 0) {
      const results = await window.api.prepareChatAttachments(workspace, attachedFiles.map(f => f.path))
      if (!mounted.current) return
      if (results.length !== attachedFiles.length || results.some(r => !r.attachment || r.error)) {
        setSendError(results.filter(r => !r.attachment || r.error).map(r =>
          `${attachedFiles.find(f => f.path === r.requestedPath)?.name ?? r.requestedPath}: ${attachmentError(r.error, appLanguage)}`
        ).join('\n') || attachmentError('unavailable', appLanguage))
        return
      }
      fullMessage += '\n\n' + attachmentPrompt(results.map(r => r.attachment!), appLanguage)
    }
    if (!mounted.current) return
    const accepted = await onSend(fullMessage, busy ? mode : undefined)
    if (!mounted.current) return
    if (accepted === false) { setSendError(L ? 'Задание не принято. Черновик сохранён — проверьте состояние агента и повторите.' : 'Task was not accepted. Draft is preserved — check agent status and retry.'); return }
    setInput(current => current === input ? '' : current)
    setAttachedFiles(current => current.filter(file => !attachedFiles.some(sent => sent.path === file.path)))
    setExpandedRef(null)
    // Clear code refs via parent
    if (onRemoveCodeRef) {
      for (let i = codeRefs.length - 1; i >= 0; i--) onRemoveCodeRef(i)
    }
    } catch {
      if (mounted.current) setSendError(L ? 'Не удалось отправить задание. Черновик и вложения сохранены. Проверьте доступ к файлам и повторите.' : 'Could not send the task. Draft and attachments are preserved. Check file access and retry.')
    } finally { submittingRef.current = false; if (mounted.current) setPreparing(false) }
  }, [input, attachedFiles, codeRefs, busy, onSend, onRemoveCodeRef, workspace, sessionId, appLanguage])

  const insertFile = (file: AttachedFile) => {
    if (submittingRef.current) return false
    if (attachedFiles.some(f => f.path === file.path)) return true
    if (attachedFiles.length >= 32) {
      setSendError(L ? 'Можно добавить до 32 файлов за одно задание.' : 'Attach up to 32 files per task.')
      return false
    }
    setAttachedFiles(prev => [...prev, file])
    setSendError('')
    return true
  }

  async function importFiles(files: File[]) {
    if (submittingRef.current || !files.length) return
    if (!workspace || sessionId === null) {
      setSendError(L ? 'Откройте проект и диалог для добавления файлов.' : 'Open a project and chat to add files.')
      return
    }
    if (files.length + attachedFiles.length > 32) {
      setSendError(L ? 'Можно добавить до 32 файлов за одно задание.' : 'Attach up to 32 files per task.')
      return
    }
    submittingRef.current = true
    setImporting(true)
    setSendError('')
    try {
      const results = await window.api.importChatFiles(workspace, files)
      if (!mounted.current) return
      setAttachedFiles(current => {
        const updated = [...current]
        for (const {name,path} of results) {
          if (path && !updated.some(f => f.path === path)) updated.push({name,path})
        }
        return updated
      })
      setSendError(results.filter(r => r.error).map(r => {
        const reason = r.error === 'copy_failed'
          ? (L ? 'Не удалось скопировать в attachments/. Проверьте права на запись и свободное место.' : 'Could not copy to attachments/. Check write access and disk space.')
          : attachmentError(r.error, appLanguage)
        return r.name ? r.name + ' — ' + reason : reason
      }).join('\n'))
      textareaRef.current?.focus()
    } catch {
      if (mounted.current) setSendError(L ? 'Не удалось добавить файлы в проект.' : 'Could not add files to the project.')
    } finally {
      submittingRef.current = false
      if (mounted.current) setImporting(false)
    }
  }

  const removeFile = (path: string) => {
    setAttachedFiles((prev) => prev.filter((f) => f.path !== path))
    setSendError('')
  }

  const noWorkspace = !workspace
  const loadingSession = Boolean(workspace && sessionId === null)
  const hasAttachments = attachedFiles.length > 0 || codeRefs.length > 0

  return (
    <div className="relative flex flex-col flex-1 min-h-0"
      onDragEnter={event=>{
        if (!event.dataTransfer.types.includes('Files')) return
        event.preventDefault()
        dragDepth.current++
        if (!noWorkspace && !loadingSession && !submittingRef.current) setDragging(true)
      }}
      onDragLeave={()=>{
        dragDepth.current = Math.max(0,dragDepth.current-1)
        if (!dragDepth.current) setDragging(false)
      }}
      onDragOver={event=>{
        if (!event.dataTransfer.types.includes('Files')) return
        event.preventDefault()
        event.dataTransfer.dropEffect = noWorkspace || loadingSession || submittingRef.current ? 'none' : 'copy'
      }}
      onDrop={event=>{
        if (!event.dataTransfer.types.includes('Files')) return
        event.preventDefault()
        dragDepth.current = 0
        setDragging(false)
        void importFiles(Array.from(event.dataTransfer.files))
      }}>
      {dragging && <div className="pointer-events-none absolute inset-2 z-[60] flex flex-col items-center justify-center gap-2 border-2 border-dashed border-blue-400 bg-[#121b2b]/95 p-4 text-center text-sm text-zinc-100">
        <strong>{L ? 'Отпустите файлы, чтобы прикрепить их' : 'Drop files to attach them'}</strong>
        <span className="text-xs text-zinc-300">{L ? 'Копии сохранятся в папке проекта attachments/' : 'Copies will be saved in the project’s attachments/ folder'}</span>
      </div>}
      {/* Messages */}
      <div className="relative min-h-0 flex-1">
        <div ref={viewRef} style={{ containerType: 'size' }} className="h-full overflow-y-auto px-5 py-5">
        <div ref={messageListRef} className="mx-auto flex w-full max-w-4xl flex-col gap-5">
          {messages.length === 0 && (
            <div className="text-center py-20 text-zinc-500">
              <div className="mb-4 text-xs uppercase tracking-[0.2em] text-zinc-600">{L ? 'Задачи · данные · исследования' : 'Tasks · data · research'}</div>
              <h2 className="text-2xl font-bold text-zinc-200 mb-2">{noWorkspace
                ? (L ? 'Выберите папку проекта' : 'Choose a project folder')
                : (L ? 'Что нужно сделать?' : 'What would you like to accomplish?')}</h2>
              <p className="text-base max-w-md mx-auto leading-relaxed mb-6 text-zinc-400">
                {noWorkspace
                  ? (L ? 'Подойдёт и пустая папка. Здесь агент будет работать с файлами и сохранять результаты.' : 'An empty folder works too. The agent will use this folder for files and results.')
                  : (L ? 'Поставьте задачу — агент соберёт данные, выполнит работу и проверит результат.' : 'Set a task — the agent gathers data, does the work, and checks the result.')}
              </p>
              {noWorkspace ? (
                onWorkspace && <OpenProjectButton ru={L} onWorkspace={onWorkspace} primary />
              ) : (
                <div className="space-y-2 text-sm text-zinc-500">
                  <p>{L ? 'Примеры задач:' : 'Example tasks:'}</p>
                  <div className="flex flex-wrap justify-center gap-2">
                    {(L ? [
                      'Изучи проект и опиши архитектуру',
                      'Сравни документы и выдели различия с источниками',
                      'Проверь данные в CSV и объясни найденные ошибки',
                      'Изучи тему и подготовь записку с проверяемыми источниками',
                    ] : [
                      'Explore the project and describe its architecture',
                      'Compile a research brief on a topic…',
                      'Compare several approaches and highlight risks',
                      'Try to reproduce a paper or open-source project',
                    ]).map((ex) => (
                      <button
                        key={ex}
                        onClick={() => { setInput(ex); textareaRef.current?.focus() }}
                        className="px-3 py-1.5 bg-zinc-800 border border-zinc-700 rounded-lg hover:border-blue-500 hover:text-blue-300 transition-colors cursor-pointer"
                      >
                        {ex}
                      </button>
                    ))}
                  </div>
                </div>
              )}
            </div>
          )}
          {chatRows(messages).map(row => {
            if (row.kind === 'batch') return <ToolActivity key={'batch:' + row.id} batch={row} busy={busy}
              language={appLanguage} externalLinksEnabled={externalLinksEnabled} onOpenLink={onOpenExternalLink} />
            const msg = row.message
            if (msg.corpusSelection) {
              return (
                <div key={msg.id} className="msg-auto-contain">
                  <SourceSelectionCard
                    payload={msg.corpusSelection}
                    workspace={workspace}
                    appLanguage={appLanguage}
                    onOpenLink={onOpenExternalLink}
                  />
                </div>
              )
            }
            const isDone = msg.role === 'status' || msg.done === true || msg.role === 'user'
            return (
              <div key={msg.id} data-pending-approval={msg.toolCalls?.some(t => t.approvalStatus === 'pending') ? 'true' : undefined} className={isDone ? 'msg-auto-contain' : undefined}>
                <MessageBubble
                  message={msg}
                  appLanguage={appLanguage}
                  onApprove={onApproval ? (id) => onApproval(id, true) : undefined}
                  onDeny={onApproval ? (id) => onApproval(id, false) : undefined}
                  externalLinksEnabled={externalLinksEnabled}
                  onOpenLink={onOpenExternalLink}
                  onCitationClick={onCitationClick}
                />
                {msg.planCheckpoint && (
                  <ResearchPlanCard items={msg.planCheckpoint.items} ru={L} disabled={preparing}
                    onApprove={msg === activePlan ? approvePlan : undefined}
                    onEdit={() => {
                      setInput(value => value || (L ? 'Измени план исследования так: ' : 'Revise the research plan as follows: '))
                      textareaRef.current?.focus()
                    }}
                  />
                )}
              </div>
            )
          })}
        </div>
        </div>
        {paused && (
          <button type="button" onClick={resume} aria-label={L ? 'К последнему сообщению' : 'Jump to latest message'}
            className="absolute bottom-3 left-1/2 grid size-8 -translate-x-1/2 cursor-pointer place-items-center rounded-full border border-zinc-600 bg-zinc-800 text-zinc-200 shadow-lg hover:bg-zinc-700">
            <svg aria-hidden="true" width="16" height="16" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round"><path d="M8 2v12m-5-5 5 5 5-5"/></svg>
          </button>
        )}
      </div>

      {/* Context usage bar */}
      {contextUsage && (
        <div className="border-t border-zinc-800/40 bg-[#0d1117] px-3 py-1 flex items-center gap-2">
          <span className="text-[10px] text-zinc-600 shrink-0">{L ? 'Контекст' : 'Context'}</span>
          <div className="flex-1 h-1.5 bg-zinc-800/80 rounded-full overflow-hidden">
            <div
              className={`h-full rounded-full transition-all duration-500 ${
                contextUsage.percent > 85 ? 'bg-red-500' :
                contextUsage.percent > 60 ? 'bg-amber-500' :
                'bg-emerald-500'
              }`}
              style={{ width: `${Math.min(contextUsage.percent, 100)}%` }}
            />
          </div>
          <span className={`text-[10px] font-mono tabular-nums shrink-0 ${
            contextUsage.percent > 85 ? 'text-red-400' :
            contextUsage.percent > 60 ? 'text-amber-400' :
            'text-zinc-500'
          }`}>
            {contextUsage.percent}%
          </span>
          <span className="text-[9px] text-zinc-700 shrink-0">
            {Math.round(contextUsage.usedTokens / 1024)}K / {Math.round(contextUsage.maxContextTokens / 1024)}K
          </span>
        </div>
      )}

      {/* Agent working indicator */}
      {busy && (
        <div className="flex flex-col gap-1 px-4 py-2 border-t border-zinc-800/40 bg-[#0d1117]">
          <div className="flex items-center gap-2 min-w-0">
            <span className="flex gap-1 shrink-0">
              <span className="w-1.5 h-1.5 bg-blue-400 rounded-full animate-[pulse-dot_1.4s_0s_infinite]" />
              <span className="w-1.5 h-1.5 bg-blue-400 rounded-full animate-[pulse-dot_1.4s_0.2s_infinite]" />
              <span className="w-1.5 h-1.5 bg-blue-400 rounded-full animate-[pulse-dot_1.4s_0.4s_infinite]" />
            </span>
            <span className="text-[11px] text-zinc-300 truncate">
              {agentActivity?.label ?? (L ? 'Агент работает…' : 'Agent working…')}
            </span>
            {busyElapsedSec > 0 && (
              <span className="text-[10px] text-zinc-600 tabular-nums shrink-0">{busyElapsedSec}с</span>
            )}
            {tokensPerSecond != null && tokensPerSecond > 0 && (
              <span className="text-[10px] text-emerald-400 tabular-nums shrink-0">
                {tokensPerSecond} tok/s
              </span>
            )}
            {onCancel && (
              <button
                onClick={onCancel}
                className="ml-auto px-2.5 py-0.5 rounded-full border border-zinc-700 text-[11px] text-zinc-400 hover:text-red-400 hover:border-red-500/40 hover:bg-red-500/10 cursor-pointer transition-colors shrink-0"
              >
                {L ? '⏹ Остановить' : '⏹ Stop'}
              </button>
            )}
          </div>
          {(agentActivity?.detail || gpuResources?.gpus?.length) && (
            <div className="flex flex-wrap items-center gap-x-3 gap-y-0.5 pl-5 text-[10px] text-zinc-500 min-w-0">
              {agentActivity?.detail && (
                <span className="truncate">{agentActivity.detail}</span>
              )}
              {gpuResources?.gpus?.[0] && (
                <span className="text-zinc-600 shrink-0">
                  GPU: {gpuResources.gpus[0].name.split(' ').slice(-2).join(' ')} ·{' '}
                  {Math.round(gpuResources.gpus[0].vramFreeMb / 1024)}/{Math.round(gpuResources.gpus[0].vramTotalMb / 1024)} GB VRAM
                </span>
              )}
            </div>
          )}
        </div>
      )}

      {managedJobs.length > 0 && <div aria-label={L ? 'Задания процесса' : 'Managed jobs'} className="px-4 py-2 border-t border-zinc-800 space-y-1 max-h-48 overflow-auto">
        {managedJobs.map(job => <details key={job.id} className="text-xs text-zinc-400">
          <summary className="cursor-pointer py-1"><span className={job.status === 'failed' ? 'text-red-400' : ''}>{toolTitle('start_job', {description:job.description}, appLanguage)}</span><span className="ml-2 text-zinc-500">{({running:L?'В работе':'Running',succeeded:L?'Завершено':'Succeeded',failed:L?'Ошибка':'Failed',canceled:L?'Отменено':'Canceled'})[job.status]} · {Math.floor(job.elapsedMs/1000)} {L?'с':'s'}</span></summary>
          <pre className="font-mono text-[11px] whitespace-pre-wrap break-all max-h-28 overflow-auto">{job.command}{'\n'}{job.stdout}{job.stderr && '\n'+job.stderr}{job.error && '\n'+job.error}</pre>
          <p className="text-[10px] text-zinc-500">{job.artifactDir}</p>
        </details>)}
      </div>}

      {/* Input area */}
      <div className="shrink-0 bg-[#0d1117]">
        <AgentRecovery workspace={workspace} sessionId={sessionId} busy={busy} language={appLanguage} />
        {/* Queued messages (stacked while the agent is busy) */}
        {queuedMessages.length > 0 && (
          <div className="flex max-h-32 flex-col gap-1 overflow-y-auto px-3 pt-2.5 pb-1">
            <div className="flex items-center gap-1.5 text-[10px] uppercase tracking-wider text-zinc-500">
              <span className="text-amber-400/80">⏳</span>
              {L ? `В очереди · ${queuedMessages.length}` : `Queued · ${queuedMessages.length}`}
            </div>
            {queuedMessages.map((q, i) => (
              <div
                key={q.id}
                className="group flex items-start gap-1.5 px-2.5 py-1.5 bg-amber-500/8 border border-amber-500/20 rounded text-[12px]"
              >
                <span className="text-amber-400/60 text-[10px] tabular-nums mt-0.5 shrink-0">{i + 1}.</span>
                <span className="flex-1 min-w-0 text-zinc-300 whitespace-pre-wrap break-words line-clamp-3">
                  <span className="text-zinc-500">{q.mode === 'steer' ? (L ? 'Уточнение: ' : 'Steering: ') : (L ? 'Следующее: ' : 'Next: ')}</span>{q.text}
                </span>
                {onRemoveQueued && (
                  <button
                    onClick={() => onRemoveQueued(q.id)}
                    title={L ? 'Убрать из очереди' : 'Remove from queue'}
                    className="w-5 h-5 flex items-center justify-center rounded text-zinc-600 hover:text-red-400 hover:bg-red-500/10 cursor-pointer text-[10px] shrink-0 transition-colors"
                  >
                    ✕
                  </button>
                )}
              </div>
            ))}
          </div>
        )}

        {/* Attached code references */}
        {codeRefs.length > 0 && (
          <div className="flex flex-col gap-1.5 px-3 pt-2.5 pb-1">
            {codeRefs.map((ref, i) => (
              <div key={`${ref.filePath}:${ref.startLine}:${ref.endLine}`} className="group">
                <div className="flex items-center gap-1.5">
                  <button
                    onClick={() => setExpandedRef(expandedRef === i ? null : i)}
                    className="flex-1 min-w-0 inline-flex items-center gap-1.5 px-2.5 py-1 bg-purple-500/8 border border-purple-500/25 rounded text-[11px] font-mono text-left hover:bg-purple-500/12 transition-colors cursor-pointer"
                  >
                    <span className="text-purple-400 text-[10px]">{'<>'}</span>
                    <span className="text-purple-300 truncate">{ref.relativePath}</span>
                    <span className="text-purple-400/50">:</span>
                    <span className="text-purple-200/80">{ref.startLine === ref.endLine ? `L${ref.startLine}` : `L${ref.startLine}–${ref.endLine}`}</span>
                    <span className="text-zinc-600 text-[10px] ml-auto shrink-0">
                      {ref.endLine - ref.startLine + 1} {pluralLines(ref.endLine - ref.startLine + 1, appLanguage)}
                    </span>
                    <span className="text-zinc-600 text-[10px]">{expandedRef === i ? '▾' : '▸'}</span>
                  </button>
                  {onRemoveCodeRef && (
                    <button
                      onClick={() => onRemoveCodeRef(i)}
                      className="w-5 h-5 flex items-center justify-center rounded text-zinc-600 hover:text-red-400 hover:bg-red-500/10 cursor-pointer text-[10px] shrink-0 transition-colors"
                    >
                      ✕
                    </button>
                  )}
                </div>
                {expandedRef === i && (
                  <div className="mt-1 ml-0.5 rounded border border-purple-500/15 bg-[#0d1117] overflow-hidden">
                    <pre className="p-2 text-[11px] leading-[16px] font-mono text-zinc-400 overflow-x-auto max-h-[150px] overflow-y-auto">
                      {ref.content.split('\n').map((line, li) => (
                        <div key={li} className="flex">
                          <span className="text-zinc-700 select-none w-8 text-right pr-2 shrink-0">{ref.startLine + li}</span>
                          <span className="text-zinc-300">{line || '\u00A0'}</span>
                        </div>
                      ))}
                    </pre>
                  </div>
                )}
              </div>
            ))}
          </div>
        )}

        {/* Attached files */}
        {attachedFiles.length > 0 && (
          <div className="mx-auto flex max-h-24 max-w-4xl flex-wrap gap-1.5 overflow-y-auto px-3 pt-2.5" aria-label={L ? 'Материалы задания' : 'Task materials'}>
            <p className="sr-only">{L ? 'Ссылки на файлы проекта. Агент прочитает их инструментами; содержимое ещё не прочитано.' : 'Project file references. The agent will read them with tools; contents have not been read yet.'}</p>
            {attachedFiles.map((f) => (
              <span
                key={f.path}
                title={f.name}
                className="inline-flex max-w-full items-center gap-1 rounded-lg border border-blue-500/25 bg-blue-500/10 pl-2.5 text-xs text-blue-200"
              >
                <span className="text-blue-400/60">@</span>
                <span className="max-w-[180px] truncate">{f.name}</span>
                <button
                  disabled={preparing}
                  onClick={() => removeFile(f.path)}
                  aria-label={(L ? 'Убрать файл ' : 'Remove file ') + f.name}
                  className="size-7 shrink-0 cursor-pointer rounded-lg text-[11px] text-blue-300 hover:bg-blue-500/20 hover:text-white"
                >
                  ✕
                </button>
              </span>
            ))}
          </div>
        )}

        {importing && <p role="status" className="px-3 pt-2 text-xs text-zinc-400">{L ? 'Добавляю файлы в проект…' : 'Adding files to the project…'}</p>}
        {sendError && <p role="alert" className="max-h-28 overflow-auto break-words whitespace-pre-wrap px-3 py-2 text-sm text-amber-200">{sendError}</p>}
        <ChatComposer textareaRef={textareaRef} workspace={workspace} loading={loadingSession}
          busy={busy} preparing={preparing || importing} onImport={importFiles} ru={L} input={input}
          hasAttachments={hasAttachments} onInput={setInput} onAttach={insertFile} onSend={handleSend} />
      </div>
    </div>
  )
}

function pluralLines(n: number, lang: 'ru' | 'en' = 'ru'): string {
  if (lang === 'en') return n === 1 ? 'line' : 'lines'
  if (n % 10 === 1 && n % 100 !== 11) return 'строка'
  if ([2, 3, 4].includes(n % 10) && ![12, 13, 14].includes(n % 100)) return 'строки'
  return 'строк'
}
