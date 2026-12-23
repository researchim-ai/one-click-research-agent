// @vitest-environment jsdom
import { afterEach, expect, it, vi } from 'vitest'
import { createElement, act } from 'react'
import { createRoot } from 'react-dom/client'
import { TaskNavigation } from '../src/components/TaskNavigation'
import { TaskResults } from '../src/components/TaskResults'
import { useEditor } from '../src/hooks/useEditor'
let root: ReturnType<typeof createRoot>, host: HTMLDivElement
const flush = async (fn: () => unknown) => { await act(async () => { await fn(); await new Promise(r=>setTimeout(r,0)) }) }
async function mount(node: any) { (globalThis as any).IS_REACT_ACT_ENVIRONMENT=true; host=document.createElement('div');document.body.appendChild(host);root=createRoot(host);await flush(()=>root.render(node)) }
afterEach(async()=>{ await act(async()=>root?.unmount());host?.remove();vi.restoreAllMocks();delete (window as any).api })
const button=(text:string)=>{const b=[...host.querySelectorAll('button')].find(b=>b.textContent?.includes(text));if(!b)throw Error('Missing button '+text);return b}

it('separates task tabs, retains drafts and routes late file reads back to their original task',async()=>{
  let slow!: (data:any)=>void
  ;(window as any).api={readFileContent:vi.fn((file:string)=>file.endsWith('slow.md')?new Promise(resolve=>{slow=resolve}):Promise.resolve({content:'SAVED',lines:1,size:5}))}
  let editor!:ReturnType<typeof useEditor>
  const View=({scope}:{scope:string})=>{editor=useEditor(scope);return null}
  await mount(createElement(View,{scope:'A'}))
  await flush(()=>editor.openFile('C:\\project\\notes.md'))
  await flush(()=>editor.updateFileContent('C:\\project\\notes.md','UNSAVED DRAFT'))
  let pending!:Promise<void>
  await flush(()=>{pending=editor.openFile('C:\\project\\slow.md')})
  await flush(()=>root.render(createElement(View,{scope:'B'})))
  expect(editor.openFiles).toEqual([])
  await flush(()=>slow({content:'LATE',lines:1,size:4}));await pending
  expect(editor.openFiles).toEqual([]);expect(editor.activeFile).toBeNull()
  await flush(()=>root.render(createElement(View,{scope:'A'})))
  expect(editor.openFiles.find(f=>f.name==='notes.md')?.content).toBe('UNSAVED DRAFT')
  expect(editor.activeFile?.name).toBe('slow.md')
  await flush(()=>editor.refreshFile('C:\\project\\notes.md'))
  expect(editor.openFiles.find(f=>f.name==='notes.md')?.content).toBe('UNSAVED DRAFT')
  await flush(()=>editor.refreshFile('C:\\project\\notes.md',true))
  expect(editor.openFiles.find(f=>f.name==='notes.md')?.content).toBe('SAVED')
})

it('does not duplicate tabs when multiple tools open the same file concurrently',async()=>{
  ;(window as any).api={readFileContent:async()=>({content:'TEXT',lines:1,size:4})}
  let editor!:ReturnType<typeof useEditor>
  const View=()=>{editor=useEditor('A');return null}
  await mount(createElement(View))
  await flush(()=>Promise.all([editor.openFile('/a.md'),editor.openFile('/a.md')]))
  expect(editor.openFiles).toHaveLength(1)
})

it('routes project navigation, independent running tasks and manual file access without a file tree',async()=>{
  ;(window as any).api={getRecentWorkspaces:async()=>['/other','/current']}
  const select=vi.fn(),running=vi.fn(),files=vi.fn()
  const props:any={workspace:'/current',sessions:[{id:'a',title:'Current research',updatedAt:2,messageCount:4},{id:'b',title:'Second task',updatedAt:1,messageCount:0}],activeSessionId:'a',task:null,language:'ru',busy:true,
    running:[{workspace:'/other',sessionId:'r',needsApproval:true}],onWorkspace:vi.fn(),onSwitch:select,onNew:vi.fn(),onRunning:running,onResearch:vi.fn(),onLibrary:vi.fn(),onFiles:files,onRules:vi.fn(),onCollapse:vi.fn(),onDelete:vi.fn()}
  await mount(createElement(TaskNavigation,props))
  expect(host.querySelector('[role="tree"]')).toBeNull()
  expect(host.querySelector('[aria-label="Удалить задачу: Current research"]')).toBeNull()
  await flush(()=>button('Second task').click());expect(select).toHaveBeenCalledWith('b')
  await flush(()=>button('other · нужно решение').click());expect(running).toHaveBeenCalledWith({workspace:'/other',sessionId:'r',needsApproval:true})
  await flush(()=>button('Файлы проекта').click());expect(files).toHaveBeenCalledOnce()
})

it('does not call an unverified task complete just because Git has changed files',async()=>{
  ;(window as any).api={getGitStatus:async()=>({isRepo:true,files:[{path:'previous-user-edit.ts',status:' M'}]})}
  const changes=vi.fn()
  const task:any={completion:'unverified',checks:[{passed:false,check:{criterion_id:'c'}}]}
  await mount(createElement(TaskResults,{workspace:'/project',sessionId:'s',outputDir:null,task,busy:false,language:'ru',onOpenFile:vi.fn(),onOverview:vi.fn(),onChecks:vi.fn(),onChanges:changes}))
  expect(host.textContent).toContain('не подтверждён')
  expect(host.textContent).toContain('0/1')
  expect(host.textContent).toContain('в том числе сделанные ранее')
  await flush(()=>button('Изменения проекта').click());expect(changes).toHaveBeenCalledOnce()
})

it('does not show an old task report or invented source counts while the new research snapshot is pending',async()=>{
  let old!: (data:any)=>void,newer!: (data:any)=>void
  ;(window as any).api={getResearchDashboard:(_ws:string,dir:string)=>new Promise(resolve=>{if(dir==='.research/old')old=resolve;else newer=resolve})}
  const open=vi.fn(),props:any={workspace:'C:\\project',sessionId:'old',outputDir:'.research/old',task:null,busy:false,language:'ru',onOpenFile:open,onOverview:vi.fn(),onChecks:vi.fn(),onChanges:vi.fn()}
  await mount(createElement(TaskResults,props))
  expect(host.textContent).not.toContain('Источников отобрано: 0')
  await flush(()=>root.render(createElement(TaskResults,{...props,sessionId:'new',outputDir:'.research/new'})))
  await flush(()=>old({run:{reportReady:true,reportPath:'.research/old/report.md'},corpus:{selected:50,selectedRead:50}}))
  expect(host.textContent).not.toContain('50');expect(host.textContent).not.toContain('Открыть отчёт')
  await flush(()=>newer({run:{reportReady:true,reportPath:'.research/new/report.md',gates:[{downgraded:true}]},corpus:{selected:8,selectedRead:6}}))
  expect(host.textContent).toContain('Есть ограничения')
  await flush(()=>button('Открыть отчёт').click())
  expect(open).toHaveBeenCalledWith('C:\\project\\.research\\new\\report.md')
})

it('opens preliminary findings from the results pane without a passing final report',async()=>{
  const open=vi.fn()
  ;(window as any).api={getResearchDashboard:async()=>({run:{reportReady:false,partialReport:true,reportPath:'.research/run/partial-report.md'}})}
  const props:any={workspace:'/project',sessionId:'partial',outputDir:'.research/run',task:null,busy:false,language:'ru',onOpenFile:open,onOverview:vi.fn(),onChecks:vi.fn(),onChanges:vi.fn()}
  await mount(createElement(TaskResults,props))
  await flush(()=>button('Предварительный отчёт').click())
  expect(open).toHaveBeenCalledWith('/project/.research/run/partial-report.md')
})
