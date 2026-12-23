import {expect,it} from 'vitest'
import {hasPlanCheckpointRequest,exactPlanSize} from '../electron/research-checkpoints'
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
it('limits exact question counts to standalone directives without interpreting ranges or examples',()=>{
 const count=(extra:string)=>exactPlanSize('Topic: 7 subquestions\nExtra directions: '+extra+'\nRun this as a managed investigation.')
 expect(count('Сформулируй два подвопроса.')).toBe(2)
 expect(count('Use exactly 4 sub-questions.')).toBe(4)
 for(const extra of ['От 2 до 4 подвопросов','Не более 3 подвопросов','Example: 4 subquestions','2–4 subquestions','Два подвопроса. Три подвопроса.'])expect(count(extra)).toBeUndefined()
})

it('counts evidence questions separately from an explicitly requested experiment card',()=>{
 const count=(extra:string)=>exactPlanSize('Requested outputs: report, ideas\nExtra directions: '+extra+'\nRun this as a managed investigation.')
 expect(count('Два подвопроса и идея проверяемого эксперимента.')).toBe(2)
 expect(count('Use three subquestions and a testable experiment idea.')).toBe(3)
 expect(count('От 2 до 4 подвопросов и идея эксперимента')).toBeUndefined()
 expect(count('Два подвопроса и ещё один подвопрос про эксперимент')).toBeUndefined()
})
