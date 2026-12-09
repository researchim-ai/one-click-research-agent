import { it, expect } from 'vitest'
import { beginTask, addTaskObservation } from '../electron/task-state'
import { smallModelCompletionGaps, repeatedCommandFailure } from '../electron/small-model-task'

it('requires criteria after actions but leaves simple answers and read-only inspection alone', () => {
 let task=beginTask(undefined,'Inspect','general')
 expect(smallModelCompletionGaps(task)).toEqual([])
 task=addTaskObservation(task,'read_file','contents',true,{path:'a'})
 expect(smallModelCompletionGaps(task)).toEqual([])
 task=addTaskObservation(task,'write_file','saved',true,{path:'a'})
 expect(smallModelCompletionGaps(task)).toHaveLength(1)
 expect(smallModelCompletionGaps({...task,criteria:[{id:'a',title:'Requested behavior'}]})).toEqual([])
 expect(smallModelCompletionGaps({...task,protocol:'research'})).toEqual([])
})
it('detects an unchanged failing command across intervening writes and other commands',()=>{
 let task=beginTask(undefined,'Fix tests','general')
 for(let i=0;i<4;i++){
  task=addTaskObservation(task,'execute_command','FAILED test_a',false,{command:'pytest'})
  task=addTaskObservation(task,'write_file','saved '+i,true,{path:'main.py'})
  task=addTaskObservation(task,'execute_command','inspected',true,{command:'pwd'})
 }
 // An unrelated successful command must not hide the recurring failure.
 expect(repeatedCommandFailure(task)).toBe(true)
 task=addTaskObservation(task,'execute_command','FAILED test_a',false,{command:'pytest'})
 expect(repeatedCommandFailure(task)).toBe(true)
 task=addTaskObservation(task,'execute_command','passed',true,{command:'pytest'})
 task=addTaskObservation(task,'execute_command','FAILED test_a',false,{command:'pytest'})
 expect(repeatedCommandFailure(task)).toBe(false)
})
it('does not confuse changing errors with an unchanged failure',()=>{
 let task=beginTask(undefined,'Fix tests','general')
 for(let i=0;i<5;i++)task=addTaskObservation(task,'execute_command','FAILED '+i,false,{command:'pytest'})
 expect(repeatedCommandFailure(task)).toBe(false)
})
it('selects coding sampling only for explicit general software work',async()=>{
 const {isPreciseCodingTask}=await import('../electron/small-model-task')
 expect(isPreciseCodingTask(beginTask(undefined,'Исправь существующую утилиту summarize_orders.py','general'))).toBe(true)
 expect(isPreciseCodingTask(beginTask(undefined,'Implement the CLI with tests','general'))).toBe(true)
 expect(isPreciseCodingTask(beginTask(undefined,'Research code editors','research'))).toBe(false)
 expect(isPreciseCodingTask(beginTask(undefined,'Explain what a function is','general'))).toBe(false)
})
it('ignores UI descriptions and Python traceback positions but keeps changed assertion values',()=>{
 let task=beginTask(undefined,'Fix tests','general')
 for(let i=0;i<4;i++)task=addTaskObservation(task,'execute_command',`Exit code: 1\nFile "test.py", line ${10+i}\nAssertionError: expected 10 got 0\nRan 1 test in 0.00${i}s`,false,{command:'python test.py',description:'Attempt '+i},{command:'python test.py',cwd:'.',inputs:{},outputs:{}})
 expect(repeatedCommandFailure(task)).toBe(true)
 let changed=beginTask(undefined,'Fix tests','general')
 for(let i=0;i<4;i++)changed=addTaskObservation(changed,'execute_command',`AssertionError: expected 10 got ${i}`,false,{command:'python test.py'})
 expect(repeatedCommandFailure(changed)).toBe(false)
})
it('localizes a missing-verification reason for Russian users',()=>{
 const task=addTaskObservation(beginTask(undefined,'Сделай файл','general'),'write_file','saved',true,{path:'a'})
 expect(smallModelCompletionGaps(task,'ru')[0]).toContain('не заданы критерии')
 expect(smallModelCompletionGaps(task,'ru')[0]).not.toContain('Action-taking')
})
