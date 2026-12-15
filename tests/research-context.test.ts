import { describe, it, expect } from 'vitest'
import * as os from 'os'
import * as fs from 'fs'
import * as path from 'path'
import { buildResumeMessageWindow, buildResearchTailMessage, primaryNextAction, resolveResearchOutputDir, resolveResearchContextMode } from '../electron/research-context'
import { decideResearchCommandIntent, extractResearchOutputDirFromText } from '../electron/research-resume'

describe('primaryNextAction (single authoritative next step)', () => {
  const base = {
    state: 'READING',
    reportExists: false,
    failedGates: [] as string[],
    selectedRead: 0,
    unreadSelected: 0,
    failedSelected: 0,
    evidenceSupported: 0,
    stalled: false,
    researchKind: 'academic',
    corpusTotal: 20,
    gatheredSources: 0,
  }

  it('the dead-end case (some read, most failed, nothing unread) points to extracting from what read — not listing', () => {
    // Exactly the hung run: 12 selected = 2 read + 10 failed, 0 unread, 0 evidence.
    const action = primaryNextAction({ ...base, selectedRead: 2, failedSelected: 10, unreadSelected: 0 })
    expect(action).toMatch(/extract_evidence_from_corpus_item|record_evidence/)
    expect(action).toMatch(/UNAVAILABLE|do not retry/i)
  })

  it('prefers reading when selected items are still unread', () => {
    expect(primaryNextAction({ ...base, unreadSelected: 5 })).toMatch(/read_full_text_batch/)
  })

  it('runs quality gates once evidence exists and nothing is left to read', () => {
    expect(primaryNextAction({ ...base, selectedRead: 6, evidenceSupported: 5, unreadSelected: 0 })).toMatch(/run_quality_gates/)
  })

  it('tells the user it is done when report.md exists and no blockers', () => {
    expect(primaryNextAction({ ...base, reportExists: true })).toMatch(/complete|final summary/i)
  })

  it('a genuine stall with no readable data recommends one new search, not looping', () => {
    const action = primaryNextAction({ ...base, stalled: true, selectedRead: 0, failedSelected: 4 })
    expect(action).toMatch(/search_openalex|search_arxiv|new search/i)
  })

  it('a plan_section_coverage blocker steers to evidence (or an honest downgrade) — never update_plan_status', () => {
    const action = primaryNextAction({
      ...base,
      state: 'GATES_FAILED',
      failedGates: ['plan_section_coverage'],
      selectedRead: 8,
      evidenceSupported: 10,
    })
    expect(action).toMatch(/extract_evidence_from_corpus_item|record_evidence|assign_corpus_to_plan/)
    expect(action).toMatch(/never call update_plan_status/i)
    expect(action).toMatch(/run_quality_gates/)
  })
})

describe('buildResumeMessageWindow (stable prefix)', () => {
  it('keeps the system prompt frozen (no working-set mutation)', () => {
    const system = 'SYSTEM PROMPT — must stay byte-identical'
    const win = buildResumeMessageWindow(system, os.tmpdir(), '.research/does-not-exist', 'brief', 'continue')
    expect(win[0].role).toBe('system')
    expect(win[0].content).toBe(system)
    expect(win.map((m) => m.role)).toEqual(['system', 'user', 'user'])
  })
})

describe('buildResearchTailMessage', () => {
  it('returns null when the run directory has no artifacts', () => {
    const tail = buildResearchTailMessage(os.tmpdir(), path.join('.research', 'nope-' + Date.now()))
    expect(tail).toBeNull()
  })
})

describe('decideResearchCommandIntent', () => {
  it('lets an action-like resume command approve a pending plan before resume handling', () => {
    expect(decideResearchCommandIntent({
      resumeLike: true,
      approvalLike: true,
      approvalPromptPending: true,
      hasOutputDir: true,
      hasSavedPlan: true,
      contextModeOff: false,
    })).toEqual({ planApproved: true, planBootstrapApproved: false, researchResume: false })
  })

  it('bootstraps plan_research when the user approves a proposed plan that is not saved yet', () => {
    expect(decideResearchCommandIntent({
      resumeLike: false,
      approvalLike: true,
      approvalPromptPending: true,
      hasOutputDir: true,
      hasSavedPlan: false,
      contextModeOff: false,
    })).toEqual({ planApproved: false, planBootstrapApproved: true, researchResume: false })
  })

  it('treats "делай" as saved-plan approval even when backend lost the visible prompt', () => {
    expect(decideResearchCommandIntent({
      resumeLike: false,
      approvalLike: true,
      approvalPromptPending: false,
      hasOutputDir: true,
      hasSavedPlan: true,
      contextModeOff: false,
    })).toEqual({ planApproved: true, planBootstrapApproved: false, researchResume: false })
  })

  it('bootstraps plan_research from "давай" even when the visible checkpoint was not persisted', () => {
    expect(decideResearchCommandIntent({
      resumeLike: false,
      approvalLike: true,
      approvalPromptPending: false,
      hasOutputDir: true,
      hasSavedPlan: false,
      contextModeOff: false,
    })).toEqual({ planApproved: false, planBootstrapApproved: true, researchResume: false })
  })

  it('does not resume without a known research output directory', () => {
    expect(decideResearchCommandIntent({
      resumeLike: true,
      approvalLike: false,
      approvalPromptPending: false,
      hasOutputDir: false,
      hasSavedPlan: false,
      contextModeOff: false,
    })).toEqual({ planApproved: false, planBootstrapApproved: false, researchResume: false })
  })
})

describe('extractResearchOutputDirFromText', () => {
  it('normalizes artifact file paths back to the run directory', () => {
    expect(extractResearchOutputDirFromText('Plan saved to .research/2026-06-12_16-44-28_rl-b-llm/plan.md')).toBe('.research/2026-06-12_16-44-28_rl-b-llm')
    expect(extractResearchOutputDirFromText('output_dir: ".research/2026-06-12_16-44-28_rl-b-llm/run.json"')).toBe('.research/2026-06-12_16-44-28_rl-b-llm')
  })
})

describe('resolveResearchOutputDir does not leak a previous run into a fresh chat', () => {
  // Reproduces the "напиши проект по RL" bug: a brand-new chat in a workspace that already had a
  // deep-research run must NOT auto-attach that run via the workspace-global fallbacks.
  function seedWorkspaceWithRun(): { ws: string; runDir: string } {
    const ws = fs.mkdtempSync(path.join(os.tmpdir(), 'res-ctx-'))
    const runDir = '.research/2026-07-28_20-59-31_reasoning-i-rl-b-llm'
    fs.mkdirSync(path.join(ws, runDir), { recursive: true })
    fs.writeFileSync(path.join(ws, '.research', 'run-state.json'), JSON.stringify({ outputDir: runDir, phase: 'report_generated', updatedAt: Date.now() }))
    return { ws, runDir }
  }

  it('returns null for an unrelated new-chat message even when a prior run exists', () => {
    const { ws } = seedWorkspaceWithRun()
    expect(resolveResearchOutputDir(ws, [], 'напиши проект по RL')).toBeNull()
    fs.rmSync(ws, { recursive: true, force: true })
  })

  it('still resumes the last run on an explicit resume message', () => {
    const { ws, runDir } = seedWorkspaceWithRun()
    expect(resolveResearchOutputDir(ws, [], 'continue')).toBe(runDir)
    fs.rmSync(ws, { recursive: true, force: true })
  })

  it('honors an explicit run dir in the current message (New Research kickoff)', () => {
    const { ws, runDir } = seedWorkspaceWithRun()
    const kickoff = `Run this as a managed deep-research.\nResearch artifact directory: ${runDir}`
    expect(resolveResearchOutputDir(ws, [], kickoff)).toBe(runDir)
    fs.rmSync(ws, { recursive: true, force: true })
  })

  it('honors a run dir found in the current session history', () => {
    const { ws, runDir } = seedWorkspaceWithRun()
    const history = [{ role: 'user', content: `output_dir: "${runDir}/run.json"` }]
    expect(resolveResearchOutputDir(ws, history, 'дай ещё источников')).toBe(runDir)
    fs.rmSync(ws, { recursive: true, force: true })
  })

  it('does NOT activate managed mode from a run dir the model itself produced (tool/assistant messages)', () => {
    // The MCTS-AlphaZero bug: a plain chat where the model spontaneously called build_corpus /
    // search with an output_dir. The `.research/...` path then lived only in tool/assistant
    // messages — it must NOT retro-activate the guarded deep-research workflow.
    const { ws, runDir } = seedWorkspaceWithRun()
    const history = [
      { role: 'user', content: 'сделай mcts alphazero для шахмат' },
      { role: 'assistant', content: `Собираю корпус в ${runDir}` },
      { role: 'tool', content: `build_corpus ok\noutput_dir: "${runDir}"\n24 rows` },
    ]
    expect(resolveResearchOutputDir(ws, history, 'добавь функцию оценки позиции')).toBeNull()
    fs.rmSync(ws, { recursive: true, force: true })
  })
})

describe('resolveResearchContextMode requires an explicit trigger', () => {
  it('is off for a normal chat message with no run dir', () => {
    expect(resolveResearchContextMode({ userMessage: 'напиши проект по RL', outputDir: null })).toBe('off')
  })
  it('a globally-saved deep-research preset alone does NOT activate managed mode', () => {
    expect(resolveResearchContextMode({ userMessage: 'напиши проект по RL', presetId: 'deep-research', outputDir: null })).toBe('off')
  })
  it('activates when a run dir is in play', () => {
    expect(resolveResearchContextMode({ userMessage: 'go', outputDir: '.research/2026-07-28_20-59-31_x' })).toBe('active')
  })
  it('is resume for an explicit continue message', () => {
    expect(resolveResearchContextMode({ userMessage: 'continue', outputDir: null })).toBe('resume')
  })
})

describe('run recovery trust boundary',()=>{
  const run='.research/2026-12-06_17-49-50_meta-learning'
  it('resolves fulltext paths, trailing punctuation and Windows separators to the containing run',()=>{
    for(const text of [`${run}/fulltext/paper.md`,`${run}/evidence.jsonl]`,`${run}).`,run.replaceAll('/','\\')+'\\fulltext\\paper.md']) {
      expect(extractResearchOutputDirFromText('output_dir: "'+text+'"')).toBe(run)
    }
    expect(extractResearchOutputDirFromText('output_dir: ".research/../outside"')).toBeNull()
  })
  it('restores from the pinned session, ignoring paths in tool results and stale observations',async()=>{
    const {compactSessionForWorkerResume,extractResearchOutputDirFromMessages}=await import('../electron/research-resume')
    const {OBSERVATION_MARKER}=await import('../electron/request-observations')
    const messages=[{role:'system',content:'SYSTEM'},{role:'user',content:'Research artifact directory: '+run},{role:'tool',content:'.research/2026-12-06_20-00-00_other/fulltext/paper.md'},{role:'user',content:OBSERVATION_MARKER+' output_dir: ".research/2026-12-06_21-00-00_wrong"'}]
    expect(extractResearchOutputDirFromMessages(messages)).toBe(run)
    const compact=compactSessionForWorkerResume({messages,researchOutputDir:run})
    expect(compact.messages.at(-1)?.content).toContain(run)
    expect(JSON.stringify(compact)).not.toContain('wrong')
    expect(JSON.stringify(compact)).not.toContain('other')
    expect(extractResearchOutputDirFromMessages(messages.slice(2))).toBeNull()
  })
})
it('never wipes a general or unbound chat when the user says continue',async()=>{
  const {compactSessionForWorkerResume}=await import('../electron/research-resume')
  const messages=[{role:'system',content:'SYSTEM'},{role:'user',content:'Train the real model; keep DATASET_NONCE independent.'},{role:'assistant',content:'Observed training progress NONCE_LOG'}]
  const general={messages,researchOutputDir:'.research/2026-12-06_17-49-50_old',task:{protocol:'general'}}
  expect(compactSessionForWorkerResume(general)).toBe(general)
  const unbound={messages}
  expect(compactSessionForWorkerResume(unbound)).toBe(unbound)
})
it('rehydrates an existing borderline review candidate from an older gate snapshot instead of requesting the same search again',async()=>{
  const {buildResearchWorkingSet}=await import('../electron/research-context')
  const {ensureResearchRunSpec}=await import('../electron/research-workflow')
  const {writeQualityGateSnapshot}=await import('../electron/quality-gates')
  const ws=fs.mkdtempSync(path.join(os.tmpdir(),'research-review-recovery-')),out='.research/old-gates'
  try{
    ensureResearchRunSpec(ws,out,{state:'GATES_FAILED',thresholds:{requireQualityPass:true}})
    fs.writeFileSync(path.join(ws,out,'corpus.jsonl'),JSON.stringify({id:'candidate-review',title:'Reinforcement Learning for Network Science: A Comprehensive Survey',publicationType:'survey',screeningStatus:'needs_review',semanticOnTopic:true,semanticRelevanceScore:38,readStatus:'queued',status:'queued_full_text',url:'https://example.invalid/review',tags:[],addedAt:0,updatedAt:0})+'\n')
    writeQualityGateSnapshot(ws,out,[{gate:'review_source_coverage',passed:false,score:50,blockers:['Only one selected review/survey source; need two.'],warnings:[]}])
    const context=buildResearchWorkingSet(ws,out,12000)
    expect(context).toContain('candidate-review')
    expect(context).toContain('Inspect the existing review candidate IDs')
    expect(context).toContain('read_corpus_item')
  }finally{fs.rmSync(ws,{recursive:true,force:true})}
})

it('grounds completion in the current report and removes its brief when evidence changes',async()=>{
  const {buildResearchWorkingSet}=await import('../electron/research-context')
  const {ensureResearchRunSpec}=await import('../electron/research-workflow')
  const {writeQualityGateSnapshot}=await import('../electron/quality-gates')
  const ws=fs.mkdtempSync(path.join(os.tmpdir(),'research-final-brief-')),out='.research/finished'
  try{
    ensureResearchRunSpec(ws,out,{state:'REPORT_READY'})
    fs.writeFileSync(path.join(ws,out,'report.md'),'# Report\n\n## Ключевые выводы\n\n- CURRENT_VERIFIED_FINDING [paper](https://example.invalid/paper).\n\n## Appendix\nEXCLUDED_APPENDIX\n')
    writeQualityGateSnapshot(ws,out,[{gate:'claim_support',passed:true,score:100,blockers:[],warnings:[]}])
    const context=buildResearchWorkingSet(ws,out,6000)
    expect(context).toContain('CURRENT_VERIFIED_FINDING')
    expect(context).toContain('Final verification: 1/1 including the report')
    expect(context).toContain('Earlier chat drafts may include rejected findings')
    expect(context).not.toContain('EXCLUDED_APPENDIX')
    fs.writeFileSync(path.join(ws,out,'evidence.jsonl'),JSON.stringify({id:'changed',claim:'New unverified claim'})+'\n')
    expect(buildResearchWorkingSet(ws,out,6000)).not.toContain('CURRENT_VERIFIED_FINDING')
    expect(buildResearchWorkingSet(ws,out,6000)).not.toContain('Final verification:')
  }finally{fs.rmSync(ws,{recursive:true,force:true})}
})

it('drops superseded drafts only from completion requests while retaining user steering and subsequent tool pairs',async()=>{
  const {researchCompletionHistory}=await import('../electron/research-context')
  const {OBSERVATION_MARKER}=await import('../electron/request-observations')
  const policy={role:'system',content:'POLICY'},task={role:'user',content:'TASK'},steer={role:'user',content:'Preserve my date range'}
  const call={role:'assistant',content:'',tool_calls:[{id:'current',function:{name:'read_file',arguments:'{}'}}]}
  const result={role:'tool',content:'CURRENT_REPORT',tool_call_id:'current'}
  const history=[policy,task,{role:'assistant',content:'REMOVED_SOURCE_FINDING'},{role:'user',content:OBSERVATION_MARKER+' OLD_STATE'},steer,call,result]
  expect(researchCompletionHistory(history,5)).toEqual([policy,task,steer,call,result])
  expect(history).toHaveLength(7)
  expect(history[2].content).toBe('REMOVED_SOURCE_FINDING')
})

it('repairs web discovery gaps by following observed source links instead of unchanged gates',()=>{
 const action=primaryNextAction({state:'GATES_FAILED',reportExists:false,failedGates:['selected_corpus_minimum'],selectedRead:1,unreadSelected:0,failedSelected:0,evidenceSupported:3,stalled:false,researchKind:'general',corpusTotal:10,gatheredSources:10})
 expect(action).toContain('fetch_url');expect(action).toContain('never invent document URLs');expect(action).toContain('Repeating unchanged quality gates cannot fix it')
})

it('directs a remaining survey gap to full texts within budget after the quote is repaired', async () => {
  const {primaryNextAction} = await import('../electron/research-context')
  const state = {state:'GATES_FAILED',reportExists:false,selectedRead:26,unreadSelected:0,failedSelected:0,
    evidenceSupported:31,stalled:false,researchKind:'academic',corpusTotal:57,gatheredSources:57,
    failedGates:['review_source_coverage']}
  expect(primaryNextAction(state)).toContain('remaining source budget')
  expect(primaryNextAction({...state,failedGates:[...state.failedGates,'claim_support']})).toContain('Repair the listed claim IDs')
})
