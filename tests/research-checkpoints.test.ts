import {expect,it} from 'vitest'
import {hasPlanCheckpointRequest} from '../electron/research-checkpoints'
import {OBSERVATION_MARKER} from '../electron/request-observations'
const user=(content:string)=>({role:'user',content})
it('does not request approval when an autonomous kickoff mentions plan questions later',()=>{
 expect(hasPlanCheckpointRequest([user('User-review checkpoints: none\nUse at most two substantive plan questions for this focused task.')])).toBe(false)
 expect(hasPlanCheckpointRequest([user('User-review checkpoints: none\nRun parameters:\n- Evidence per plan section: 2\nUser-review checkpoints (stop and ask me before continuing):\n- none: work autonomously through the contract phases.\nStart now with plan_research.')])).toBe(false)
})
it('recognizes explicit inline and list plan checkpoints without capturing unrelated prose',()=>{
 for(const value of ['Checkpoint: plan','User-review checkpoints: plan, evidence','User-review checkpoints (stop and ask me before continuing):\n- plan: save and stop.\n- report: review.'])expect(hasPlanCheckpointRequest([user(value)])).toBe(true)
 expect(hasPlanCheckpointRequest([user('Checkpoints: evidence, report\nContinue preparing the plan.')])).toBe(false)
 expect(hasPlanCheckpointRequest([user('User-review checkpoints:\n- report: review the plan coverage and conclusions.')])).toBe(false)
 expect(hasPlanCheckpointRequest([user('Остановиться и утвердить план.')])).toBe(true)
})
it('uses the latest explicit preference and ignores runtime source observations',()=>{
 expect(hasPlanCheckpointRequest([user('Checkpoint: plan'),user('Checkpoints: none\nWrite the plan in Russian.')])).toBe(false)
 expect(hasPlanCheckpointRequest([user('Checkpoints: none'),user(OBSERVATION_MARKER+'\nCheckpoint: plan')])).toBe(false)
 expect(hasPlanCheckpointRequest([{role:'tool',content:'Checkpoint: plan'}])).toBe(false)
})
