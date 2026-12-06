// @vitest-environment jsdom
import { act,createElement } from 'react'
import { createRoot } from 'react-dom/client'
import { it,expect } from 'vitest'
import { buildRunTimeline,useRunActivity } from '../src/hooks/useRunActivity'
import { RunActivityDrawer } from '../src/components/RunActivityDrawer'
import type { ChatMessage } from '../src/hooks/useAgent'
it('reconstructs the timeline from saved chat history on reload without receiving any new events',()=>{
 const messages:ChatMessage[]=[{id:'one',role:'assistant',content:'Сравнил результаты.',done:true,toolCalls:[{name:'execute_command',args:{command:'test'},result:'Exit code: 0\n0 failed, 8 passed'}]}]
 const first=buildRunTimeline(messages,false),reloaded=buildRunTimeline(JSON.parse(JSON.stringify(messages)),false)
 expect(reloaded).toEqual(first);expect(first).toHaveLength(2);expect(first[0].status).toBe('ok');expect(first[1]).toMatchObject({noteKind:'agent',detail:'Сравнил результаты.'})
 expect(first[0].startedAt).toBe(0);expect(first[0].durationMs).toBeUndefined()
})
it('shows nonzero command exits and interrupted work accurately and drops the previous chat on switch',()=>{
 const messages:ChatMessage[]=[{id:'one',role:'assistant',content:'',toolCalls:[{name:'execute_command',args:{},result:'Exit code: 7\nFailure'},{name:'read_file',args:{path:'log'}}]}]
 expect(buildRunTimeline(messages,true).map(s=>s.status)).toEqual(['failed','running'])
 expect(buildRunTimeline(messages,false).map(s=>s.status)).toEqual(['failed','interrupted'])
 expect(buildRunTimeline([],true)).toEqual([])
})
it('shows generation before the first tool, then renders restored tools and agent commentary in the activity drawer',async()=>{
 ;(globalThis as any).IS_REACT_ACT_ENVIRONMENT=true
 const host=document.createElement('div');document.body.appendChild(host);const root=createRoot(host)
 function Harness({messages,busy}:{messages:ChatMessage[];busy:boolean}){const activity=useRunActivity(messages,busy,{phase:'llm_generate',label:'Подготавливаю ответ…'});return createElement(RunActivityDrawer,{...activity,open:true,onClose(){},workspace:'/fixture',appLanguage:'ru'})}
 try{
  await act(async()=>root.render(createElement(Harness,{messages:[],busy:true})))
  expect(host.textContent).toContain('Подготавливаю ответ…');expect(host.textContent).toContain('Агент готовит следующий шаг');expect(host.textContent).not.toContain('Ожидание / простой')
  const messages:ChatMessage[]=[{id:'saved',role:'assistant',content:'Сохранённое пояснение агента',done:true,toolCalls:[{name:'read_file',args:{path:'/fixture/data.csv'},result:'Actual saved file contents'}]}]
  await act(async()=>root.render(createElement(Harness,{messages,busy:false})))
  expect(host.textContent).toContain('Чтение файла');expect(host.textContent).toContain('Сохранённое пояснение агента');expect(host.textContent).not.toContain('Пока нет действий')
  await act(async()=>root.render(createElement(Harness,{messages:[],busy:false})))
  expect(host.textContent).not.toContain('Сохранённое пояснение агента');expect(host.textContent).toContain('В этом диалоге пока нет записанных действий')
 }finally{await act(async()=>root.unmount());host.remove()}
})
