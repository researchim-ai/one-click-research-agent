import { serviceFetch } from './service-http'
/**
 * Lightweight sub-researcher: a constrained agent loop that uses search + reflect tools
 * to answer a focused sub-question and return a short synthesised report. Results are
 * funnelled into the parent's SourceTracker so citations flow into the main report.
 *
 * The implementation deliberately avoids re-entering the full runAgent so that it can
 * stay fully synchronous-ish (search tools are sync via subprocess) and be invoked
 * from within a tool call.
 */

import { getSourceTracker, extractSourcesFromToolResult } from './sources'
import { renderPrompt } from './prompts'
import { normalizeLlmBase } from './llm-endpoint'

export interface SubResearcherOptions {
  task: string
  maxIters?: number
  parentSessionId: string
  budgetTokens?: number
  apiUrl: string
  temperature?: number
  allowedSearchTools?: string[] | null
}

export interface SubResearcherResult {
  report: string
  iterations: number
  sourcesAdded: number
  toolCallsMade: string[]
  status?: 'completed' | 'partial' | 'error'
}

const SUB_TOOLS = [
  'search_web',
  'search_arxiv',
  'search_openalex',
  'search_huggingface_papers',
  'search_crossref',
  'search_semantic_scholar',
  'search_pubmed',
]

const MAX_PARALLEL = 3
let activeSubs = 0

export function canSpawnMore(): boolean {
  return activeSubs < MAX_PARALLEL
}

export async function runSubResearcher(
  opts: SubResearcherOptions,
  executeAnyTool: (name: string, args: any) => string,
): Promise<SubResearcherResult> {
  if (activeSubs >= MAX_PARALLEL) {
    return {
      report: `Error: sub-researcher capacity reached (${MAX_PARALLEL} already running). Wait for earlier ones to finish or sequence them.`,
      iterations: 0,
      sourcesAdded: 0,
      toolCallsMade: [],
    }
  }
  activeSubs++
  try {
    const tracker = getSourceTracker(opts.parentSessionId)
    const startCount = tracker.count()
    const toolCallsMade: string[] = []

    const maxIter = Number.isFinite(opts.maxIters) ? Math.max(1, Math.min(10, Math.floor(opts.maxIters!))) : 6
    const allowedTools = opts.allowedSearchTools ? SUB_TOOLS.filter(t => opts.allowedSearchTools!.includes(t)) : SUB_TOOLS
    let remainingTokens = Number.isFinite(opts.budgetTokens) ? Math.max(128, Math.min(8192, Math.floor(opts.budgetTokens!))) : 4096
    let status: SubResearcherResult['status'] = 'partial'
    const systemPrompt = renderPrompt('sub_researcher.system', {
      task: opts.task,
      maxIters: maxIter,
      tools: allowedTools.join(', '),
    })

    const messages: any[] = [
      { role: 'system', content: systemPrompt + '\n\nCurrent local date: ' + new Date().toLocaleDateString('sv-SE') },
      { role: 'user', content: `Investigate and answer: ${opts.task}` },
    ]

    let finalText = ''
    let iterations = 0
    for (let i = 0; i <= maxIter && remainingTokens > 0; i++) {
      iterations = i + 1
      let response: Response
      try {
        response = await serviceFetch(`${normalizeLlmBase(opts.apiUrl)}/v1/chat/completions`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            model: 'local',
            messages,
            temperature: opts.temperature ?? 0.3,
            max_tokens: Math.min(1200, remainingTokens),
            chat_template_kwargs: { enable_thinking: false }, reasoning_effort: 'none',
            tools: toolCallsMade.length >= maxIter ? [] : allowedTools.map((name) => ({
              type: 'function',
              function: { name, parameters: { type: 'object', properties: { query: { type: 'string' }, max_results: { type: 'number' } }, required: ['query'] } },
            })),
          }),
          signal: AbortSignal.timeout(120000),
        })
      } catch (e: any) {
        finalText = `Error: sub-researcher LLM request failed: ${e?.message || e}`
        status = 'error'
        break
      }
      if (!response.ok) {
        finalText = `Error: sub-researcher LLM HTTP ${response.status}`
        status = 'error'
        break
      }
      const json: any = await response.json()
      const choice = json?.choices?.[0]
      const msg = choice?.message
      if (!msg) { finalText = 'Error: sub-researcher received empty response'; break }
      remainingTokens -= Math.max(1, Number(json.usage?.completion_tokens) || Math.ceil(JSON.stringify(msg).length / 3))
      messages.push(msg)
      const toolCalls = msg.tool_calls
      if (!toolCalls || toolCalls.length === 0) {
        finalText = String(msg.content || '').trim()
        status = finalText && choice.finish_reason === 'stop' ? 'completed' : 'partial'
        break
      }
      for (const tc of toolCalls) {
        const fn = tc.function || {}
        const name = fn.name || ''
        if (!allowedTools.includes(name) || toolCallsMade.length >= maxIter) {
          messages.push({ role: 'tool', tool_call_id: tc.id, content: `Tool ${name} is unavailable or the tool budget is exhausted. Synthesize the available evidence; do not call more tools.` })
          continue
        }
        let args: any = {}
        try { args = typeof fn.arguments === 'string' ? JSON.parse(fn.arguments) : (fn.arguments || {}) } catch { args = {} }
        if (!args || typeof args !== 'object' || Array.isArray(args)) args = {}
        args.max_results = Math.max(1, Math.min(10, Number(args.max_results) || 5))
        toolCallsMade.push(name)
        let result: string
        try { result = executeAnyTool(name, args) } catch (e: any) { result = `Error: ${e?.message || e}` }
        try {
          const sources = extractSourcesFromToolResult(name, result)
          if (sources.length > 0) {
            const canonical = sources.map(s => `[${tracker.add(s)}] ${s.title} — ${s.url}`)
            result = `Canonical citation IDs (use these, not result positions):\n${canonical.join('\n')}\n\nSearch data:\n${result}`
          }
        } catch {}
        const clipped = result.length > 4000 ? result.slice(0, 4000) + '\n… [truncated]' : result
        messages.push({ role: 'tool', tool_call_id: tc.id, content: clipped })
      }
    }

    if (!finalText.trim()) finalText = 'Sub-researcher finished without a final answer.'
    const sourcesAdded = tracker.count() - startCount
    return { report: finalText, iterations, sourcesAdded, toolCallsMade, status }
  } finally {
    activeSubs--
  }
}
