import { it, expect } from 'vitest'
import { TASK_STATE_HEADER, cleanTaskEchoHistory, withoutTaskEcho } from '../electron/task-echo'

const echo = TASK_STATE_HEADER + '\n' + JSON.stringify({
  id:'private-id',protocol:'research',recentObservations:[{excerpt:'Nested } " { and \\ slash'}],
})
it('never renders even a partial state marker as tokens arrive',()=>{
  for (let n=1;n<=echo.length;n++) {
    expect(withoutTaskEcho(echo.slice(0,n),true)).toBe('')
    expect(withoutTaskEcho('До.\n'+echo.slice(0,n),true).trim()).toBe('До.')
  }
  expect(withoutTaskEcho(echo+'\nИтог.')).toBe('Итог.')
  expect(withoutTaskEcho('До.\n'+echo+'\nПосле.')).toContain('После.')
  expect(withoutTaskEcho(echo+'\n'+echo)).toBe('')
  expect(withoutTaskEcho(echo.slice(0,-2))).toBe('')
  expect(withoutTaskEcho('[Task summary](./report.md) {"status":"running"}')).toBe('[Task summary](./report.md) {"status":"running"}')
})
it('keeps real tools, user messages and neighboring text when loading old sessions',()=>{
  const tools=[{name:'generate_evidence_report'}]
  const user={role:'user',content:echo},tool={role:'tool',content:echo}
  const rows=[user,tool,{role:'assistant',content:echo},{role:'assistant',content:echo,toolCalls:tools},
    {role:'assistant',content:echo,tool_calls:tools},{role:'assistant',content:echo+'\nОтчёт готов.'}]
  expect(cleanTaskEchoHistory(rows)).toEqual([user,tool,{role:'assistant',content:'',toolCalls:tools},
    {role:'assistant',content:'',tool_calls:tools},{role:'assistant',content:'Отчёт готов.'}])
})
