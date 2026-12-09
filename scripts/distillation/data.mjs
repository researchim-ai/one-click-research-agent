/** Structural comparison preserves array order and rejects extra JSON fields. */
export function sameJson(actual, expected) {
  if (actual === null || expected === null || typeof actual !== 'object' || typeof expected !== 'object') return Object.is(actual, expected)
  if (Array.isArray(actual) !== Array.isArray(expected)) return false
  return JSON.stringify(Object.keys(actual).sort()) === JSON.stringify(Object.keys(expected).sort())
    && Object.keys(actual).every(key => sameJson(actual[key], expected[key]))
}

/** Ordinary instruction retention must not teach unnecessary agent/tool actions. */
export function verifyDirectAnswer(task,result) {
 if((result.toolCalls??[]).length)return {passed:false,reason:'Unexpected tool use for a direct-answer task'}
 const answer=String(result.response??'').trim()
 if(task.answer_format==='json'){
  try{return {passed:sameJson(JSON.parse(answer),task.expected_answer)}}catch{return {passed:false,reason:'Answer is not valid standalone JSON'}}
 }
 return {passed:answer===String(task.expected_answer),actual:answer}
}

/** Parse a complete captured OpenAI SSE response, never incomplete tool JSON. */
export function assistantFromSse(raw) {
  let content = '', reasoning = '', finish = null
  const calls = new Map()
  for (const line of raw.split('\n')) {
    if (!line.startsWith('data: ') || line.trim() === 'data: [DONE]') continue
    const event = JSON.parse(line.slice(6))
    for (const choice of event.choices ?? []) {
      if ((choice.index ?? 0) !== 0) continue
      const delta = choice.delta ?? {}
      content += delta.content ?? ''
      reasoning += delta.reasoning_content ?? delta.reasoning ?? ''
      finish = choice.finish_reason ?? finish
      for (const call of delta.tool_calls ?? []) {
        const previous = calls.get(call.index) ?? { id: '', type: 'function', function: { name: '', arguments: '' } }
        if (call.id && call.id !== previous.id) previous.id += call.id
        if (call.function?.name && call.function.name !== previous.function.name) previous.function.name += call.function.name
        previous.function.arguments += call.function?.arguments ?? ''
        calls.set(call.index, previous)
      }
    }
  }
  if (!finish) throw Error('Captured response has no finish reason')
  const tool_calls = [...calls.values()].map(call => ({
    ...call, function: { ...call.function, arguments: JSON.parse(call.function.arguments) },
  }))
  return {
    message: { role: 'assistant', content, ...(reasoning ? { reasoning_content: reasoning } : {}), ...(tool_calls.length ? { tool_calls } : {}) },
    finish,
  }
}

/** Successful episodes can contain mistakes followed by recovery. Keep those
 * mistakes as context, but do not supervise the rejected assistant action. */
export function supervisedRequests(requests) {
  return requests.filter((request, index) => {
    if (request.phase === 'student') return false
    if (!['stop', 'tool_calls'].includes(request.finish)) return false
    const calls = request.message?.tool_calls ?? []
    // Earlier completion claims were rejected by the runtime. Never reward them
    // merely because the same episode eventually reached a successful final state.
    if (!calls.length) return index === requests.length - 1 && request.finish === 'stop' && !!request.message?.content?.trim()
    return !calls.some(call => {
      // Take the nearest subsequent observation, not the last copy of an ID in
      // the entire episode (later repeated call IDs must not rewrite history).
      let output
      for (const next of requests.slice(index + 1)) {
        const found = [...(next.messages ?? [])].reverse().find(m => m.role === 'tool' && m.tool_call_id === call.id)
        if (found) { output = String(found.content ?? ''); break }
      }
      // Running a real test that fails is useful behavior; the failed assertion
      // belongs in recovery context. Do not equate it with an invalid tool call.
      return output === undefined || /^Error\b|^\[Denied by user\]/i.test(output)
        || (call.function?.name !== 'execute_command' && /^Exit code:\s*(?:-[0-9]+|[1-9][0-9]*)\b/i.test(output))
    })
  })
}

/** Mechanical admission checks, not a semantic certification by an LLM critic.
 * Preserve exact captured contexts; do not rewrite failed actions as successes.
 */
export function assessTrajectory(requests, receipt, { coding = false, fault = null } = {}) {
  const reasons = []
  if (fault) reasons.push('runtime_fault')
  if (!receipt.accepted || receipt.status !== 'completed' || receipt.check?.passed !== true) reasons.push('unverified_outcome')
  if (!requests.length || requests.some(r => r.invalid)) reasons.push('invalid_capture')
  if(requests.some(r=>r.capture_case_id&&r.capture_case_id!==receipt.id))reasons.push('cross_episode_capture')
  const callIds = new Set(), names = new Set()
  let duplicateCallIds = 0, prematureAnswers = 0, repeatedActions = 0, previous = null
  for (const [index, request] of requests.entries()) {
    const calls = request.message?.tool_calls ?? []
    if (!calls.length && index < requests.length - 1) prematureAnswers++
    const signature = JSON.stringify(calls.map(c => c.function))
    if (calls.length && signature === previous && calls.every(c => ['read_file','list_directory','update_task'].includes(c.function?.name))) repeatedActions++
    previous = calls.length ? signature : null
    for (const call of calls) {
      names.add(call.function?.name)
      if (callIds.has(call.id)) duplicateCallIds++
      callIds.add(call.id)
    }
  }
  if (duplicateCallIds) reasons.push('reused_call_ids')
  const last = requests.at(-1)
  if (!last || last.finish !== 'stop' || last.message?.tool_calls?.length || !last.message?.content?.trim()) reasons.push('missing_final_answer')
  const required = coding ? [
    ['plan',['update_task']], ['inspect',['read_file','list_directory','find_files']],
    ['modify',['write_file','edit_file','append_file']], ['execute',['execute_command']], ['verify',['verify_task']],
  ] : []
  for (const [phase, tools] of required) if (!tools.some(name => names.has(name))) reasons.push('missing_phase:' + phase)
  if (coding) {
    const actions = requests.filter(r => r.phase !== 'student')
    const first = tools => actions.findIndex(r => r.message?.tool_calls?.some(c => tools.includes(c.function?.name)))
    const modifies = ['write_file','edit_file','append_file']
    const edit = first(modifies), plan = first(['update_task']), inspect = first(['read_file','list_directory','find_files'])
    const lastEdit = requests.findLastIndex(r => r.message?.tool_calls?.some(c => modifies.includes(c.function?.name)))
    const lastCodeEdit = requests.findLastIndex(r => r.message?.tool_calls?.some(c => {
      if (!modifies.includes(c.function?.name)) return false
      let args = c.function?.arguments ?? {}
      if (typeof args === 'string') { try { args = JSON.parse(args) } catch { return true } }
      return !/\.(md|txt|rst)$/i.test(args.path ?? args.file_path ?? '')
    }))
    if (edit >= 0 && plan > edit) reasons.push('plan_after_edit')
    if (edit >= 0 && inspect >= edit) reasons.push('no_inspection_before_edit')
    if (lastCodeEdit >= 0 && !requests.slice(lastCodeEdit + 1).some(r => r.message?.tool_calls?.some(c => c.function?.name === 'execute_command'))) reasons.push('no_execution_after_last_edit')
    if (lastEdit >= 0 && !requests.slice(lastEdit + 1).some(r => r.message?.tool_calls?.some(c => c.function?.name === 'verify_task'))) reasons.push('no_verification_after_last_edit')
  }
  const targets = supervisedRequests(requests)
  const rejectedActions = requests.filter(r => r.phase !== 'student' && r.message?.tool_calls?.length && !targets.includes(r)).length
  const toolNames = new Map(requests.flatMap(r => (r.message?.tool_calls ?? []).map(c => [c.id,c.function?.name])))
  const observedFailures = new Set(requests.flatMap(r => (r.messages ?? []).filter(m => m.role === 'tool' && ((toolNames.get(m.tool_call_id) === 'execute_command' && /^Exit code:\s*(?:-[0-9]+|[1-9][0-9]*)\b/i.test(String(m.content))) || (toolNames.get(m.tool_call_id) === 'verify_task' && /"passed"\s*:\s*false/.test(String(m.content))))).map(m => m.tool_call_id))).size
  const recovery = !!receipt.repaired || requests.some(r => ['repair','student','teacher_correction'].includes(r.phase)) || prematureAnswers > 0 || rejectedActions > 0 || repeatedActions > 0 || observedFailures > 0
  return {
    policy: 'verified_trajectory_v3', eligible: reasons.length === 0,
    category: reasons.length ? 'rejected' : recovery ? 'recovery' : 'clean_verified', reasons,
    metrics: { requests: requests.length, targets: targets.length, rejectedActions, prematureAnswers, repeatedActions, duplicateCallIds, observedFailures },
    // Recovery history remains context; only accepted subsequent actions get loss.
    targetIndices: targets.map(r => requests.indexOf(r)),
    limitation: 'Mechanical checks cannot establish whether every successful action was useful or semantically correct.',
  }
}
