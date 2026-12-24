// @vitest-environment jsdom
import { it, expect, vi } from 'vitest'
import { createElement, act } from 'react'
import { createRoot } from 'react-dom/client'
import { Chat } from '../src/components/Chat'
import { TaskStrip } from '../src/components/TaskStrip'
import { TaskDashboard } from '../src/components/TaskDashboard'
import { MarkdownViewer } from '../src/components/MarkdownViewer'
import type { AgentTask } from '../electron/task-state'

vi.mock('../src/components/MessageBubble', () => ({ MessageBubble: () => null }))
vi.mock('../src/components/AgentRecovery', () => ({ AgentRecovery: () => null }))
vi.mock('../src/components/SourceSelectionCard', () => ({ SourceSelectionCard: () => null }))
vi.mock('../src/components/CodeEditor', () => ({ CodeEditor: () => createElement('div',null,'EDITOR') }))

;(globalThis as any).IS_REACT_ACT_ENVIRONMENT = true
Element.prototype.scrollIntoView = vi.fn()
vi.stubGlobal("ResizeObserver", class { observe() {} disconnect() {} })
const flush = async (fn: () => unknown = () => {}) => { await act(async () => { fn(); await new Promise(resolve => setTimeout(resolve,0)) }) }
let counter = 0
function draft(workspace: string, input: string, files = [{path:workspace+'/data.csv',name:'data.csv'}]) {
  sessionStorage.setItem('agent-chat-draft:v1:'+JSON.stringify([workspace,'session']),JSON.stringify({input,files,mode:'followup'}))
}
function mount() {
  const container=document.createElement('div');document.body.appendChild(container)
  const root=createRoot(container)
  return {container,root,async close(){await act(async()=>root.unmount());container.remove();delete (window as any).api}}
}
function send(container: HTMLElement) { (container.querySelector('[aria-label="Отправить задание"]') as HTMLButtonElement).click() }

it('keeps draft and attachments on failure, and sends references only after successful validation', async () => {
  const workspace='attachment-failure-'+(++counter);draft(workspace,'Сравни данные')
  const prepare=vi.fn().mockResolvedValue([{requestedPath:workspace+'/data.csv',error:'unavailable'}])
  const readFileContent=vi.fn(), onSend=vi.fn(async()=>true)
  ;(window as any).api={prepareChatAttachments:prepare,readFileContent}
  const ui=mount()
  try {
    await flush(()=>ui.root.render(createElement(Chat,{key:workspace,workspace,sessionId:'session',messages:[],busy:false,onSend})))
    await flush(()=>send(ui.container))
    expect(onSend).not.toHaveBeenCalled();expect(readFileContent).not.toHaveBeenCalled()
    expect(ui.container.querySelector('[role="alert"]')?.textContent).toContain('Не удалось получить доступ')
    expect(ui.container.querySelector('textarea')?.value).toBe('Сравни данные')
    prepare.mockResolvedValue([{requestedPath:workspace+'/data.csv',attachment:{path:'data.csv',reader:'read_file',size:900000,modifiedAt:1}}])
    await flush(()=>send(ui.container))
    expect(onSend).toHaveBeenCalledOnce()
    expect(onSend.mock.calls[0][0]).toMatch(/^Сравни данные/)
    expect(onSend.mock.calls[0][0]).toContain('содержимое ещё не прочитано')
    expect(ui.container.querySelector('textarea')?.value).toBe('')
    expect(ui.container.querySelector('[aria-label="Убрать файл data.csv"]')).toBeNull()
  } finally {await ui.close()}
})

it('a delayed preflight cannot send into a different project, and the original draft returns', async () => {
  const a='race-a-'+(++counter),b='race-b-'+counter;draft(a,'ALPHA');draft(b,'BRAVO',[])
  let release!: (value: any) => void
  ;(window as any).api={prepareChatAttachments:()=>new Promise(resolve=>{release=resolve})}
  const onSend=vi.fn(),ui=mount()
  const render=(workspace:string)=>ui.root.render(createElement(Chat,{key:workspace,workspace,sessionId:'session',messages:[],busy:false,onSend}))
  try {
    await flush(()=>render(a));await flush(()=>send(ui.container));await flush(()=>render(b))
    await flush(()=>release([{requestedPath:a+'/data.csv',attachment:{path:'data.csv',reader:'read_file',size:1,modifiedAt:1}}]))
    expect(onSend).not.toHaveBeenCalled();expect(ui.container.querySelector('textarea')?.value).toBe('BRAVO')
    await flush(()=>render(a));expect(ui.container.querySelector('textarea')?.value).toBe('ALPHA')
    expect(ui.container.textContent).toContain('data.csv')
  } finally {await ui.close()}
})

it('a rejected send preserves the draft and explains the failure in the chosen language', async () => {
  const workspace='send-error-'+(++counter);draft(workspace,'Не теряй задание',[])
  const ui=mount()
  try {
    await flush(()=>ui.root.render(createElement(Chat,{key:workspace,workspace,sessionId:'session',messages:[],busy:false,onSend:async()=>{throw Error('IPC failed')}})))
    await flush(()=>send(ui.container))
    expect(ui.container.querySelector('[role="alert"]')?.textContent).toContain('Черновик и вложения сохранены')
    expect(ui.container.querySelector('textarea')?.value).toBe('Не теряй задание')
  } finally {await ui.close()}
})

const task: AgentTask={version:1,id:'t',objective:'Проверить документы',protocol:'general',status:'completed',phase:'verifying',createdAt:1,updatedAt:2,revision:1,steps:[],criteria:[],checks:[],observations:[],directions:[],reason:''}
it('the persistent strip shows approval and stale state, rather than a misleading completed status', async () => {
  const ui=mount(), onChat=vi.fn(),onCancel=vi.fn()
  try {
    await flush(()=>ui.root.render(createElement(TaskStrip,{task,error:'',busy:true,language:'ru',awaitingApproval:true,onDetails:vi.fn(),onChat,onCancel})))
    expect(ui.container.textContent).toContain('Ожидает одобрения');expect(ui.container.textContent).not.toContain('Ответ готов')
    await flush(()=>Array.from(ui.container.querySelectorAll('button')).find(b=>b.textContent==='К одобрению')!.click())
    expect(onChat).toHaveBeenCalledOnce()
    await flush(()=>Array.from(ui.container.querySelectorAll('button')).find(b=>b.textContent==='Остановить')!.click())
    expect(onCancel).toHaveBeenCalledOnce()
    await flush(()=>ui.root.render(createElement(TaskStrip,{task,error:'IPC',busy:false,language:'en',awaitingApproval:false,onDetails:vi.fn(),onChat,onCancel})))
    expect(ui.container.textContent).toContain('showing the last snapshot')
  } finally {await ui.close()}
})

it('the overview delegates composition to the conversation and has no competing input', async () => {
  const ui=mount(),onCompose=vi.fn()
  try {
    await flush(()=>ui.root.render(createElement(TaskDashboard,{task:null,error:'',busy:false,language:'ru',onSend:vi.fn(),onResearch:vi.fn(),workspace:'A',onOpenFile:vi.fn(),onCompose})))
    expect(ui.container.querySelector('textarea')).toBeNull()
    await flush(()=>Array.from(ui.container.querySelectorAll('button')).find(b=>b.textContent==='Сравни документы и выдели противоречия')!.click())
    expect(onCompose).toHaveBeenCalledWith('Сравни документы и выдели противоречия')
  } finally {await ui.close()}
})

it('keeps composition available during inference and routes a steering message explicitly', async () => {
  const workspace='steer-'+(++counter)
  sessionStorage.setItem('agent-chat-draft:v1:'+JSON.stringify([workspace,'session']),JSON.stringify({input:'Учитывай сроки',files:[],mode:'steer'}))
  const onSend=vi.fn(async()=>true),ui=mount()
  try {
    await flush(()=>ui.root.render(createElement(Chat,{key:workspace,workspace,sessionId:'session',messages:[],busy:true,onSend})))
    expect(ui.container.querySelector('textarea')?.disabled).toBe(false)
    await flush(()=>(ui.container.querySelector('[aria-label="Отправить агенту"]') as HTMLButtonElement).click())
    expect(onSend).toHaveBeenCalledWith('Учитывай сроки','steer')
    expect(ui.container.querySelector('textarea')?.disabled).toBe(false)
  } finally {await ui.close()}
})

it('the result viewer localizes preview actions in both modes', async () => {
  const ui=mount()
  try {
    await flush(()=>ui.root.render(createElement(MarkdownViewer,{file:{path:'/a/result.md',name:'result.md',content:'# Итог',language:'markdown',kind:'text',size:10,lines:1},appLanguage:'ru'})))
    expect(ui.container.textContent).toContain('Просмотр документа')
    expect(ui.container.textContent).not.toContain('Markdown preview')
    await flush(()=>Array.from(ui.container.querySelectorAll('button')).find(b=>b.textContent==='Редактировать')!.click())
    expect(ui.container.textContent).toContain('Просмотр');expect(ui.container.textContent).not.toContain('Preview')
  } finally {await ui.close()}
})

it('navigates to the pending approval when requested and blocks composition while a session is opening', async () => {
  const workspace='approval-'+(++counter),ui=mount(), onSend=vi.fn()
  const messages: any[]=[{id:'approval',role:'assistant',content:'',done:false,toolCalls:[{name:'write_file',args:{path:'result.md'},approvalStatus:'pending',approvalId:'p'}]}]
  try {
    await flush(()=>ui.root.render(createElement(Chat,{key:workspace,workspace,sessionId:'session',messages,busy:true,onSend})))
    vi.mocked(Element.prototype.scrollIntoView).mockClear()
    await flush(()=>ui.root.render(createElement(Chat,{key:workspace,workspace,sessionId:'session',messages,busy:true,onSend,composeRequest:{id:1,target:'approval'}})))
    expect(Element.prototype.scrollIntoView).toHaveBeenCalledWith({block:'center',behavior:'smooth'})
    await flush(()=>ui.root.render(createElement(Chat,{key:workspace+'-loading',workspace,sessionId:null,messages:[],busy:false,onSend})))
    expect(ui.container.querySelector('textarea')?.disabled).toBe(true)
    expect(ui.container.querySelector('textarea')?.placeholder).toBe('Открываю историю задачи…')
  } finally {await ui.close()}
})

it('offers review only for the current plan and preserves unsent edits', async () => {
  const ui = mount()
  const onSend = vi.fn(async () => true)
  const workspace = 'review-plan'
  draft(workspace, 'Уточни Q2', [])
  const item = { id: 'Q1', text: 'JEPA | MAE', done: false, level: 0 }
  const plan = { id: '1', role: 'assistant' as const, content: '', done: true, planCheckpoint: { intro: '', items: [item] } }
  const props = { workspace, sessionId: 'session', onSend, busy: false, planReviewPending: true }
  try {
    await flush(() => ui.root.render(createElement(Chat, { ...props, messages: [plan] })))
    expect(ui.container.querySelector('ol')?.textContent).toContain(item.text)
    const buttons = ui.container.querySelectorAll<HTMLButtonElement>('footer button')
    await flush(() => buttons[1].click())
    expect(document.activeElement).toBe(ui.container.querySelector('textarea'))
    expect(ui.container.querySelector('textarea')?.value).toBe('Уточни Q2')
    expect(onSend).not.toHaveBeenCalled()
    await flush(() => buttons[0].click())
    expect(onSend).toHaveBeenCalledWith('Утверждаю план')
    await flush(() => ui.root.render(createElement(Chat, { ...props, messages: [plan, { id: '2', role: 'user', content: 'Дальше' }] })))
    expect(ui.container.querySelector('footer button')).toBeNull()
  } finally { await ui.close() }
})

it('opens project search from the plus button and attaches a file without changing the draft',async()=>{
  const workspace='picker-'+(++counter),ui=mount()
  draft(workspace,'Сравни данные',[])
  const listFiles=vi.fn().mockResolvedValue([{name:'data',isDir:true,children:[{path:'/data/paper.csv',name:'paper.csv'}]}])
  ;(window as any).api={listFiles}
  try {
    await flush(()=>ui.root.render(createElement(Chat,{workspace,sessionId:'session',messages:[],busy:false,onSend:vi.fn()})))
    const plus=ui.container.querySelector<HTMLButtonElement>('[aria-label="Добавить файлы"]')!
    expect(plus.textContent).toBe('')
    await flush(()=>plus.click())
    const search=ui.container.querySelector<HTMLInputElement>('[aria-label="Поиск файлов проекта"]')!
    expect(document.activeElement).toBe(search)
    await flush(()=>search.dispatchEvent(new KeyboardEvent('keydown',{key:'Enter',bubbles:true})))
    expect(ui.container.querySelector('[aria-label="Убрать файл data/paper.csv"]')).toBeTruthy()
    expect(plus.getAttribute('aria-expanded')).toBe('false')
    expect(document.activeElement).toBe(ui.container.querySelector('textarea'))
    expect(ui.container.querySelector('textarea')?.value).toBe('Сравни данные')
    expect(listFiles).toHaveBeenCalledOnce()
  } finally {await ui.close()}
})

it('ignores legacy queue preferences and queues only an explicit one-off send',async()=>{
  const workspace='mode-'+(++counter),ui=mount(),onSend=vi.fn(async()=>false)
  draft(workspace,'Учитывай сроки',[])
  try {
    await flush(()=>ui.root.render(createElement(Chat,{workspace,sessionId:'session',messages:[],busy:true,onSend})))
    expect(ui.container.querySelector('[aria-label="Как применить сообщение"]')).toBeNull()
    const area=ui.container.querySelector('textarea')!
    const enter=(init:KeyboardEventInit={})=>flush(()=>area.dispatchEvent(new KeyboardEvent('keydown',{key:'Enter',bubbles:true,...init})))
    await enter({shiftKey:true})
    await enter({isComposing:true})
    expect(onSend).not.toHaveBeenCalled()
    await enter()
    await enter({ctrlKey:true})
    await enter({metaKey:true})
    const options=ui.container.querySelector<HTMLButtonElement>('[aria-label="Варианты отправки"]')!
    await flush(()=>options.click())
    await flush(()=>options.dispatchEvent(new KeyboardEvent('keydown',{key:'Escape',bubbles:true})))
    expect(options.getAttribute('aria-expanded')).toBe('false')
    await flush(()=>options.click())
    await flush(()=>ui.container.querySelector<HTMLButtonElement>('[data-send-options] button:last-child')!.click())
    await enter()
    expect(onSend.mock.calls).toEqual(['steer','followup','followup','followup','steer'].map(mode=>['Учитывай сроки',mode]))
  } finally {await ui.close()}
})

it('offers computer files and accepts drops without sending or losing the draft',async()=>{
  const workspace='drop-'+(++counter),ui=mount(),onSend=vi.fn()
  draft(workspace,'Сравни данные',[])
  const importChatFiles=vi.fn().mockResolvedValue([{name:'attachments/paper.md',path:workspace+'/attachments/paper.md'}])
  ;(window as any).api={importChatFiles,listFiles:vi.fn(async()=>[])}
  try {
    await flush(()=>ui.root.render(createElement(Chat,{workspace,sessionId:'session',messages:[],busy:false,onSend})))
    await flush(()=>ui.container.querySelector<HTMLButtonElement>('[aria-label="Добавить файлы"]')!.click())
    const fileInput=ui.container.querySelector<HTMLInputElement>('input[type=file]')!
    const click=vi.spyOn(fileInput,'click').mockImplementation(()=>{})
    const upload=ui.container.querySelector<HTMLButtonElement>('[data-picker] button')!
    expect(upload.textContent).toContain('С компьютера')
    await flush(()=>upload.click())
    expect(click).toHaveBeenCalledOnce()
    const area=ui.container.querySelector('textarea')!
    const files=[new File(['test'],'paper.md')]
    const event=Object.assign(new Event('drop',{bubbles:true,cancelable:true}),{dataTransfer:{types:['Files'],files}})
    await flush(()=>area.dispatchEvent(event))
    expect(event.defaultPrevented).toBe(true)
    expect(importChatFiles).toHaveBeenCalledWith(workspace,files)
    expect(ui.container.querySelector('[aria-label="Убрать файл attachments/paper.md"]')).toBeTruthy()
    expect(area.value).toBe('Сравни данные')
    expect(onSend).not.toHaveBeenCalled()
  } finally {await ui.close()}
})

it.each(['ru', 'en'] as const)('opens a project directly from the empty %s chat and handles cancellation', async appLanguage => {
  const ui = mount(), onWorkspace = vi.fn()
  const path = 'C:\\Users\\Аня\\Мой проект'
  const pickDirectory = vi.fn().mockResolvedValueOnce(null).mockResolvedValueOnce(path)
  ;(window as any).api = { pickDirectory }
  try {
    await flush(() => ui.root.render(createElement(Chat, {
      appLanguage, workspace: '', sessionId: null, messages: [], busy: false, onSend: vi.fn(), onWorkspace,
    })))
    const open = Array.from(ui.container.querySelectorAll('button')).find(b => b.textContent === (appLanguage === 'ru' ? 'Открыть проект' : 'Open project'))!
    await flush(() => open.click())
    expect(onWorkspace).not.toHaveBeenCalled()
    await flush(() => open.click())
    expect(onWorkspace).toHaveBeenCalledWith(path)
  } finally { await ui.close() }
})
