// @vitest-environment jsdom
import { afterEach, expect, it, vi } from 'vitest'
import { createElement, act } from 'react'
import { createRoot } from 'react-dom/client'
import { SettingsPanel } from '../src/components/SettingsPanel'
import { ResearchArtifacts } from '../src/components/ResearchArtifacts'
import { Sidebar } from '../src/components/Sidebar'

let root: ReturnType<typeof createRoot>, host: HTMLDivElement
const flush = async (fn: () => unknown) => { await act(async () => { fn(); await new Promise(r => setTimeout(r, 0)) }) }
async function mount(component: any) {
  ;(globalThis as any).IS_REACT_ACT_ENVIRONMENT = true
  host = document.createElement('div'); document.body.appendChild(host); root = createRoot(host)
  await flush(() => root.render(component))
}
function button(text: string) {
  const found = [...host.querySelectorAll('button')].find(b => b.textContent?.includes(text))
  if (!found) throw new Error('Missing button: ' + text)
  return found
}
afterEach(async () => { await act(async () => root?.unmount()); host?.remove(); vi.restoreAllMocks(); delete (window as any).api })

it('keeps unsaved agent changes saveable after moving to another settings section and guards close', async () => {
  const saveConfig = vi.fn(async () => {}), close = vi.fn()
  ;(window as any).api = {
    getConfig: async () => ({appLanguage:'ru',generationMode:'thinking'}), detectResources: async () => ({gpus:[]}),
    getTools: async () => [], listPrompts: async () => [], getModelFamilies: async () => [], getModelVariants: async () => [],
    getWebSearchStatus: async () => ({}), getLlamaInfo: async () => ({}), onBuildStatus: () => () => {}, saveConfig,
  }
  await mount(createElement(SettingsPanel, {open:true,onClose:close,initialTab:'agent'}))
  await flush(() => button('Instruct (без рассуждения)').click())
  await flush(() => button('Модель').click())
  expect(host.querySelector('[aria-label="Не сохранено"]')).not.toBeNull()
  const confirm = vi.spyOn(window, 'confirm').mockReturnValue(false)
  await flush(() => host.querySelector<HTMLButtonElement>('[aria-label="Закрыть настройки"]')!.click())
  expect(confirm).toHaveBeenCalledOnce(); expect(close).not.toHaveBeenCalled()
  await flush(() => button('Сохранить настройки агента').click())
  expect(saveConfig).toHaveBeenCalledWith(expect.objectContaining({generationMode:'instruct'}))
  expect(host.querySelector('[aria-label="Не сохранено"]')).toBeNull()
  await flush(() => host.querySelector<HTMLButtonElement>('[aria-label="Закрыть настройки"]')!.click())
  expect(close).toHaveBeenCalledOnce(); expect(confirm).toHaveBeenCalledOnce()
})

it('requests only the active research artifacts and ignores a late reply from the previous run', async () => {
  let old!: (items: any[]) => void
  const list = vi.fn((_ws: string, dir: string) => dir.endsWith('/old') ? new Promise(resolve => { old = resolve }) : Promise.resolve([{relPath:'.research/new/report.md',kind:'markdown',size:10,mtime:0}]))
  ;(window as any).api = {listResearchArtifacts:list,getResearchPlan:vi.fn(async()=>({items:[],progress:{total:0,done:0,pct:0}}))}
  const props = {workspace:'C:\\work',outputDir:'.research/old',onOpenFile:vi.fn()}
  await mount(createElement(ResearchArtifacts,props))
  await flush(() => root.render(createElement(ResearchArtifacts,{...props,outputDir:'.research/new'})))
  await flush(() => old([{relPath:'.research/old/report.md',kind:'markdown',size:10,mtime:0}]))
  await flush(() => button('🗂').click())
  expect(host.textContent).toContain('.research/new/report.md'); expect(host.textContent).not.toContain('.research/old/report.md')
  await flush(() => button('📝').click())
  expect(props.onOpenFile).toHaveBeenCalledWith('C:\\work\\.research\\new\\report.md')
  expect(list).toHaveBeenLastCalledWith('C:\\work','.research/new')
})

it('keeps changes visible as a dedicated view and does not replace a new project with stale IPC data', async () => {
  let oldTree!: (items:any[]) => void, oldGit!: (status:any) => void
  const open = vi.fn(), diff = vi.fn()
  ;(window as any).api = {
    listFiles: (ws:string) => ws==='old' ? new Promise(resolve=>{oldTree=resolve}) : Promise.resolve([{name:'new.ts',path:'new/new.ts',isDir:false}]),
    getGitStatus: (ws:string) => ws==='old' ? new Promise(resolve=>{oldGit=resolve}) : Promise.resolve({isRepo:true,branch:'main',files:[{path:'new.ts',status:' M'}]}),
    getGitNumstat: async()=>[], onWorkspaceFilesChanged:()=>()=>{},
  }
  const props = {workspace:'old',onWorkspaceChange:vi.fn(),onFileClick:open,onReset:vi.fn(),onOpenDiff:diff,serverOnline:true}
  await mount(createElement(Sidebar,props))
  await flush(()=>root.render(createElement(Sidebar,{...props,workspace:'new'})))
  await flush(()=>{oldTree([{name:'old.ts',path:'old/old.ts',isDir:false}]);oldGit({isRepo:true,files:[{path:'old.ts',status:' M'}]})})
  expect(host.textContent).not.toContain('old.ts')
  await flush(()=>button('Изменения').click())
  expect(host.querySelector('[role="tree"]')?.hasAttribute('hidden')).toBe(true)
  expect(host.textContent).toContain('new.ts')
  await flush(()=>host.querySelector<HTMLButtonElement>('[title="Показать diff"]')!.click())
  expect(diff).toHaveBeenCalledWith('new/new.ts', undefined)
})

it('indexes the active project from app settings instead of the most recently opened unrelated folder', async () => {
  const stats = vi.fn(async () => ({docs:2,chunks:4,hasVectors:false})), recents = vi.fn(async () => ['/other-project'])
  ;(window as any).api = {
    getConfig:async()=>({appLanguage:'ru'}),detectResources:async()=>({gpus:[]}),getTools:async()=>[],listPrompts:async()=>[],
    getModelFamilies:async()=>[],getModelVariants:async()=>[],getWebSearchStatus:async()=>({}),getRecentWorkspaces:recents,
    embedStatus:async()=>({}),onEmbedDownloadProgress:()=>()=>{},onKnowledgeIndexProgress:()=>()=>{},knowledgeIndexStats:stats,
  }
  await mount(createElement(SettingsPanel,{open:true,onClose:vi.fn(),initialTab:'research',workspace:'/active-project'}))
  expect(stats).toHaveBeenCalledWith('/active-project'); expect(recents).not.toHaveBeenCalled()
  expect(host.textContent).toContain('/active-project'); expect(host.textContent).not.toContain('/other-project')
})

