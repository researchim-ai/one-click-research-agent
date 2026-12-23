// @vitest-environment jsdom
import { act, createElement } from 'react'
import { createRoot } from 'react-dom/client'
import { it, expect, vi } from 'vitest'
import type { ChatMessage } from '../src/hooks/useAgent'
import { chatRows, countCalls } from '../src/utils/tool-activity'
import { ActivityButton, ToolActivity } from '../src/components/ToolActivity'
import { useRunActivity } from '../src/hooks/useRunActivity'

const first: ChatMessage = {id:'a',role:'assistant',content:'',done:true,toolCalls:[
  {name:'read_file',args:{path:'paper.md'},result:'evidence'},
  {name:'execute_command',args:{command:'check'},result:'Exit code: 2\nfailed test'},
]}
const note: ChatMessage = {id:'b',role:'status',content:'🗜️ Сжатие chat-истории'}
const last: ChatMessage = {id:'c',role:'assistant',content:'Сверяю данные.',toolCalls:[{name:'record_evidence',args:{}}]}

it('groups adjacent batches across routine updates, retaining prose and approvals',()=>{
  const messages: ChatMessage[] = [first,note,last,{id:'warn',role:'status',content:'⚠ Ошибка'},
    {...first,id:'pending',toolCalls:[{name:'write_file',args:{},approvalStatus:'pending'}]},
    {...first,id:'plan',planCheckpoint:{items:[]} as any},{...first,id:'more'}]
  const rows=chatRows(messages)
  expect(rows.map(r=>r.kind==='batch'?r.calls.length:r.message.id)).toEqual([3,'c','warn','pending','plan',2])
  expect(rows[1]).toMatchObject({message:{content:last.content,toolCalls:undefined}})
  expect(last.toolCalls).toHaveLength(1)
  expect(countCalls([...first.toolCalls!,...last.toolCalls!],false)).toEqual({total:3,ok:1,failed:1,running:0,interrupted:1,skipped:0,recovered:0})
})

it('expands, filters and inspects a failed command without losing expansion as the turn progresses',async()=>{
  ;(globalThis as any).IS_REACT_ACT_ENVIRONMENT=true
  const host=document.createElement('div'),root=createRoot(host)
  const render=(messages:ChatMessage[])=>{
    const batch=chatRows(messages)[0]
    if(batch.kind!=='batch')throw Error('missing batch')
    return act(async()=>root.render(createElement(ToolActivity,{batch,busy:true,language:'ru'})))
  }
  const click=async (text:string)=>act(async()=>[...host.querySelectorAll('button')].find(b=>b.textContent?.includes(text))!.click())
  try{
    await render([first,note,last])
    expect(host.querySelector('button')?.getAttribute('aria-label')).toContain('Вызовов — 3, успешно — 1, в работе — 1, ошибок — 1')
    expect(host.textContent).not.toContain('paper.md')
    await click('Всего')
    expect(host.textContent).toContain('paper.md')
    await render([first,note,{...last,toolCalls:[{...last.toolCalls![0],result:'OK'}]}])
    expect(host.textContent).toContain(note.content)
    await click('Только ошибки')
    expect(host.textContent).not.toContain('paper.md')
    await click('Ошибка')
    expect(host.textContent).toContain('failed test')
    await click('Всего')
    expect(host.textContent).not.toContain('failed test')
  }finally{await act(async()=>root.unmount())}
})

it('keeps the activity button scoped to the chat, beyond the timeline window and without counting warning notes as tool errors',async()=>{
  ;(globalThis as any).IS_REACT_ACT_ENVIRONMENT=true
  const host=document.createElement('div'),root=createRoot(host),onClick=vi.fn()
  function Header({messages}:{messages:ChatMessage[]}) {
    const activity=useRunActivity(messages,true,null)
    return createElement(ActivityButton,{ru:false,counts:activity.counts,onClick})
  }
  try{
    const messages:ChatMessage[]=[first,...Array.from({length:401},(_,i)=>({id:String(i),role:'status' as const,content:'⚠ warning'})),last]
    await act(async()=>root.render(createElement(Header,{messages})))
    expect(host.querySelector('button')?.title).toContain('Calls 3, succeeded 1, running 1, failed 1')
    host.querySelector('button')!.click()
    expect(onClick).toHaveBeenCalledOnce()
    await act(async()=>root.render(createElement(Header,{messages:[]})))
    expect(host.textContent).toBe('Activity')
  }finally{await act(async()=>root.unmount())}
})

it('uses a short research item label and keeps the full run path in the tool arguments',async()=>{
  const {toolSubject}=await import('../src/utils/tool-presentation')
  const args={output_dir:'.research/2026-12-16_16-28-23_jepa-long-topic',plan_item_id:'Q9'}
  expect(toolSubject('record_evidence',args)).toBe('Q9')
  expect(toolSubject('run_quality_gates',{output_dir:args.output_dir})).toBe('')
  expect(args.output_dir).toContain('jepa-long-topic')
})
