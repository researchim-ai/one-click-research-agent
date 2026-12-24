// @vitest-environment jsdom
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { createElement, act } from "react";
import { createRoot } from "react-dom/client";
const state = vi.hoisted(() => ({ online: false, collapsed: false, busy: false, fileOpen: false, cancels: 0, task: null as any, autoOpenFile: null as any, openedPaths: [] as string[], filePath: '/kept/project/file.ts' }));
vi.mock("../src/hooks/useAgent", () => {
  const noop = vi.fn(),
    snapshot = {
      messages: [],
      busy: false,
      downloadProgress: null,
      buildStatus: null,
      workspace: "/kept/project",
      setWorkspace: noop,
      contextUsage: null,
      tokensPerSecond: null,
      autoOpenFile: null,
      agentActivity: null,
      busyElapsedSec: 0,
      gpuResources: null,
      sendMessage: noop,
      startResearchRun: noop,
      resetChat: noop,
      pollStatus: noop,
      respondApproval: noop,
      cancel: noop,
      queuedMessages: [],
      removeQueuedMessage: noop,
      sessions: [],
      activeSessionId: "s",
      newSession: noop,
      switchToSession: noop,
      removeSession: noop,
      runningProjects: [],
      openRunningProject: noop,
    };
  return {
    useAgent: () => ({
      ...snapshot,
      busy: state.busy,
      autoOpenFile: state.autoOpenFile,
      cancel: () => { state.cancels++ },
      status: {
        serverRunning: state.online,
        serverHealth: { status: state.online ? "ok" : "offline" },
      },
    }),
  };
});
vi.mock("../src/hooks/useEditor", () => ({
  useEditor: () => ({
    openFiles: state.fileOpen ? [{path:'/kept/project/file.ts',name:'file.ts',content:'ORIGINAL',language:'typescript',kind:'text',lines:1,size:8}] : [],
    activeFile: state.fileOpen ? {path:state.filePath,name:state.filePath.split('/').pop(),content:'REPORT_VIEW_NONCE',language:state.filePath.endsWith('.md')?'markdown':'typescript',kind:'text',lines:1,size:8} : null,
    activeFilePath: state.fileOpen ? '/kept/project/file.ts' : null,
    openFile: vi.fn((file:string)=>{state.openedPaths.push(file);state.filePath=file;state.fileOpen=true}),
    closeFile: vi.fn(),
    closeAll: vi.fn(),
    closeOthers: vi.fn(),
    refreshFile: vi.fn(),
    setActiveFilePath: vi.fn(),
  }),
}));
vi.mock("../src/hooks/useResizable", () => ({
  useResizable: () => ({
    size: 250,
    collapsed: state.collapsed,
    setCollapsed: vi.fn(),
    onMouseDown: vi.fn(),
  }),
}));
vi.mock("../src/hooks/useAgentTask", () => ({
  useAgentTask: () => ({ task: state.task, error: null }),
}));
vi.mock("../src/hooks/useRunActivity", () => ({
  useRunActivity: () => ({
    steps: [],
    toolStats: {},
    running: false,
    failedCount: 0,
  }),
}));
vi.mock("../src/components/Sidebar", () => ({
  Sidebar: (p: any) =>
    createElement(
      "div",
      { "data-testid": "files", "data-workspace": p.workspace },
      "FILE_TREE",
    ),
}));
vi.mock("../src/components/SetupWizard", () => ({
  SetupWizard: (p: any) =>
    createElement(
      "main",
      { "data-testid": "setup" },
      createElement(
        "button",
        { "data-testid": "skip-setup", onClick: p.onComplete },
        "Open workspace",
      ),
    ),
}));
vi.mock("../src/components/StatusBar", () => ({
  StatusBar: () => createElement("footer", { "data-testid": "statusbar" }),
}));
vi.mock("../src/components/TitleBar", () => ({
  TitleBar: (p: any) => createElement("header", null, p.children),
}));
vi.mock("../src/components/CodeEditor", () => ({ CodeEditor: () => createElement('textarea', { 'aria-label':'test-editor-draft', defaultValue:'ORIGINAL' }) }));
vi.mock("../src/components/Terminal", () => ({ Terminal: () => null }));
vi.mock("../src/components/Chat", () => ({ Chat: (p: any) => createElement('div', { 'data-testid':'chat-body' }, createElement('textarea', { 'aria-label':'test-chat-draft', defaultValue:'', 'data-busy':String(p.busy) }), p.resultSummary) }));
vi.mock("../src/components/SettingsPanel", () => ({
  SettingsPanel: () => null,
}));
vi.mock("../src/components/MarkdownViewer", () => ({
  MarkdownViewer: (p:any) => createElement('article',{'data-testid':'report-preview'},p.file.content),
}));
vi.mock("../src/components/MediaViewer", () => ({ MediaViewer: () => null }));
vi.mock("../src/components/TaskStrip", () => ({ TaskStrip: (p: any) => createElement('div', null, createElement('button', { 'data-testid': 'task-details', onClick: p.onDetails }, 'Task details'), createElement('button', { 'data-testid': 'task-result', onClick: p.onResult }, 'Result')) }));
vi.mock('../src/components/TaskResults', () => ({ TaskResults: () => createElement('section', { 'data-testid':'task-results' }, 'Результаты и проверка') }));
vi.mock("../src/components/TaskDashboard", () => ({
  TaskDashboard: () => null,
}));
vi.mock("../src/components/SourcesPanel", () => ({ SourcesPanel: () => null }));
vi.mock("../src/components/ResearchArtifacts", () => ({
  ResearchArtifacts: () => null,
}));
vi.mock("../src/components/ResearchDashboard", () => ({
  ResearchDashboard: () => null,
}));
vi.mock("../src/components/NewResearchDialog", () => ({
  NewResearchDialog: () => null,
}));
vi.mock("../src/components/ResearchLibrary", () => ({
  ResearchLibrary: () => null,
}));
vi.mock("../src/components/RunActivityDrawer", () => ({
  RunActivityDrawer: () => null,
}));
vi.mock("../src/components/ProjectSettings", () => ({
  ProjectSettings: () => null,
}));
vi.mock("../src/components/SessionTabs", () => ({ SessionTabs: () => null }));
vi.mock("../src/components/EditorTabs", () => ({ EditorTabs: () => null }));
vi.mock("../src/components/DiffViewer", () => ({ DiffViewer: () => null }));
import { App } from "../src/App";
let root: ReturnType<typeof createRoot>, container: HTMLDivElement;
beforeEach(() => { localStorage.removeItem('oca.workspace-layout'); state.busy=false; state.fileOpen=false; state.cancels=0; state.task=null; state.autoOpenFile=null; state.openedPaths=[]; state.filePath='/kept/project/file.ts' })
const flush = async (fn: () => unknown) => {
  await act(async () => {
    fn();
    await new Promise((r) => setTimeout(r, 0));
  });
};
async function mount() {
  (globalThis as any).IS_REACT_ACT_ENVIRONMENT = true;
  (window as any).api = {
    getConfig: async () => ({ appLanguage: "ru", generationMode: "instruct" }),
    onMenuAction: () => () => {},
  };
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
  await flush(() => root.render(createElement(App)));
}
afterEach(async () => {
  await act(async () => root?.unmount());
  container?.remove();
  delete (window as any).api;
  localStorage.removeItem('oca.workspace-layout');
});
it.each([false, true])(
  "isolates setup from the file rail, divider and offline status when collapsed=%s",
  async (collapsed) => {
    state.online = false;
    state.collapsed = collapsed;
    await mount();
    expect(container.querySelector("[data-testid=setup]")).not.toBeNull();
    expect(container.querySelector("[data-testid=files]")).toBeNull();
    expect(container.querySelector('[title="Развернуть панель"]')).toBeNull();
    expect(container.querySelector(".resize-handle")).toBeNull();
    expect(container.querySelector("[data-testid=statusbar]")).toBeNull();
    state.online = true;
    await flush(() => root.render(createElement(App)));
    expect(container.querySelector("[data-testid=setup]")).toBeNull();
    expect(container.querySelector('[aria-label="Проекты и задачи"]')).not.toBeNull()
    expect(container.querySelector('[data-testid=files]')).toBeNull()
    expect(container.querySelector('.resize-handle')).toBeNull()
    expect(container.querySelector("[data-testid=statusbar]")).not.toBeNull();
    state.online = false;
    await flush(() => root.render(createElement(App)));
    expect(container.querySelector("[data-testid=setup]")).toBeNull();
    expect(container.querySelector("[data-testid=statusbar]")).not.toBeNull();
  },
);
it("restores the same workspace after the user explicitly opens it without starting a model", async () => {
  state.online = false;
  state.collapsed = false;
  await mount();
  await flush(() =>
    (
      container.querySelector("[data-testid=skip-setup]") as HTMLButtonElement
    ).click(),
  );
  expect(container.querySelector("[data-testid=setup]")).toBeNull();
  expect(container.querySelector<HTMLSelectElement>('[aria-label="Текущий проект"]')?.value).toBe('/kept/project')
  expect(container.querySelector('[data-testid=files]')).toBeNull()
  await flush(() => [...container.querySelectorAll('button')].find(button => button.textContent?.includes('Файлы проекта'))!.click())
  expect(container.querySelector('[data-testid=files]')?.getAttribute('data-workspace')).toBe('/kept/project')

});

it('opens task details explicitly and can return to the full conversation', async () => {
  state.online = true; state.collapsed = false
  await mount()
  expect(container.querySelector('[aria-label="Результат задачи"]')?.getAttribute('aria-hidden') === 'true').toBe(true)
  await flush(() => container.querySelector<HTMLButtonElement>('[data-testid="task-details"]')!.click())
  expect(container.querySelector('[aria-label="Результат задачи"]')?.getAttribute('aria-hidden') === 'true').toBe(false)
  await flush(() => container.querySelector<HTMLButtonElement>('[aria-label="Скрыть рабочую область"]')!.click())
  expect(container.querySelector('[aria-label="Результат задачи"]')?.getAttribute('aria-hidden') === 'true').toBe(true)
  await flush(() => container.querySelector<HTMLButtonElement>('[data-testid="task-details"]')!.click())
  expect(container.querySelector('[aria-label="Результат задачи"]')?.getAttribute('aria-hidden') === 'true').toBe(false)
})

it('switches editor-first and agent-first without remounting drafts, stopping work or changing the task', async () => {
  state.online=true; state.collapsed=false; state.busy=true; state.fileOpen=true
  localStorage.setItem('oca.workspace-layout','editor')
  await mount()
  const chat=container.querySelector<HTMLTextAreaElement>('[aria-label="test-chat-draft"]')!
  const editor=container.querySelector<HTMLTextAreaElement>('[aria-label="test-editor-draft"]')!
  chat.value='MESSAGE DRAFT'; editor.value='UNSAVED CODE'
  expect(container.querySelector('[data-testid=files]')).not.toBeNull()
  await flush(()=>[...container.querySelectorAll('button')].find(button=>button.textContent==='Агент')!.click())
  expect(container.querySelector('[data-testid=files]')).toBeNull()
  expect(container.querySelector('[aria-label="test-chat-draft"]')).toBe(chat)
  expect(container.querySelector('[aria-label="test-editor-draft"]')).toBe(editor)
  expect(editor.value).toBe('UNSAVED CODE'); expect(chat.value).toBe('MESSAGE DRAFT')
  expect(chat.dataset.busy).toBe('true'); expect(state.cancels).toBe(0)
  expect(localStorage.getItem('oca.workspace-layout')).toBe('agent')
  await flush(()=>[...container.querySelectorAll('button')].find(button=>button.textContent==='Редактор')!.click())
  expect(container.querySelector('[data-testid=files]')).not.toBeNull()
  expect(container.querySelector('[aria-label="test-chat-draft"]')).toBe(chat)
  expect(container.querySelector('[aria-label="test-editor-draft"]')).toBe(editor)
  expect(localStorage.getItem('oca.workspace-layout')).toBe('editor')
  await act(async()=>root.unmount());container.remove()
  await mount()
  expect(container.querySelector('[data-layout="editor"]')).not.toBeNull()
})

it('falls back to agent view for an invalid preference and can switch if preference storage is unavailable', async () => {
  state.online=true;state.collapsed=false
  localStorage.setItem('oca.workspace-layout','invalid')
  await mount()
  expect(container.querySelector('[data-layout="agent"]')).not.toBeNull()
  const save=vi.spyOn(Storage.prototype,'setItem').mockImplementation(()=>{throw Error('Storage unavailable')})
  try { await flush(()=>[...container.querySelectorAll('button')].find(button=>button.textContent==='Редактор')!.click()) }
  finally { save.mockRestore() }
  expect(container.querySelector('[data-layout="editor"]')).not.toBeNull()
})

// The result card belongs to the explicit work area, never to the message list.
it.each([false,true])('keeps task results out of the conversation when busy=%s', async busy => {
  state.online=true;state.collapsed=false;state.busy=busy;state.fileOpen=false
  state.task={id:'task',title:'Проверить проект',objective:'Проверить проект',protocol:'general',status:'running',phase:'executing',steps:[],criteria:[],checks:[],projectGates:[]}
  localStorage.setItem('oca.workspace-layout','agent')
  await mount()
  expect(container.querySelector('[data-testid="task-results"]')).toBeNull()
  await flush(()=>container.querySelector<HTMLButtonElement>('[data-testid="task-details"]')!.click())
  await flush(()=>Array.from(container.querySelectorAll<HTMLButtonElement>('[aria-label="Рабочая область"] button')).find(button=>button.textContent==='Результат')!.click())
  const card=container.querySelector('[data-testid="task-results"]')
  expect(card).not.toBeNull()
  expect(card!.closest('[aria-label="Результат задачи"]')).not.toBeNull()
  expect(container.querySelector('[data-testid="chat-body"]')!.textContent).not.toContain('Результаты и проверка')
  await flush(()=>container.querySelector<HTMLButtonElement>('[aria-label="Скрыть рабочую область"]')!.click())
  expect(container.querySelector('[data-testid="task-results"]')).toBeNull()
})
it.each([['agent','hidden'],['editor','hidden'],['agent','overview'],['editor','overview']])('reveals the generated report in %s view from %s state',async(layout,panel)=>{
  state.online=true;state.collapsed=false;localStorage.setItem('oca.workspace-layout',layout)
  await mount()
  await flush(()=>container.querySelector<HTMLButtonElement>('[data-testid="task-details"]')!.click())
  if(panel==='hidden')await flush(()=>container.querySelector<HTMLButtonElement>('[aria-label="Скрыть рабочую область"]')!.click())
  await flush(()=>{state.autoOpenFile={path:'/kept/project/.research/run/report.md',workspace:'/kept/project',sessionId:'s',token:1};root.render(createElement(App))})
  await flush(()=>root.render(createElement(App)))
  expect(state.openedPaths).toContain('/kept/project/.research/run/report.md')
  expect(container.querySelector('[aria-label="Результат задачи"]')?.getAttribute('aria-hidden')).not.toBe('true')
  expect(container.querySelector('[data-testid="report-preview"]')?.textContent).toBe('REPORT_VIEW_NONCE')
})
it('does not open a late report event in a different visible conversation',async()=>{
  state.online=true;state.collapsed=false;await mount()
  await flush(()=>{state.autoOpenFile={path:'/other/.research/run/report.md',workspace:'/other',sessionId:'other-session',token:2};root.render(createElement(App))})
  expect(state.openedPaths).toEqual([])
})

it.each(['agent', 'editor'])('opens a folder in one click and shows paths for recent projects in %s mode', async layout => {
  state.online = true
  state.collapsed = false
  localStorage.setItem('oca.workspace-layout', layout)
  await mount()
  const pick = vi.fn().mockResolvedValue('/data/project')
  window.api.pickDirectory = pick
  window.api.getRecentWorkspaces = async () => ['/kept/project', '/data/project']
  const open = container.querySelector<HTMLButtonElement>('header button[title="Выбрать папку проекта"]')!
  await flush(() => open.click())
  expect(pick).toHaveBeenCalledOnce()
  const recent = container.querySelector<HTMLButtonElement>('header button[aria-label="Недавние проекты"]')!
  await flush(() => recent.click())
  expect(container.querySelector('header button[title="/kept/project"]')?.getAttribute('aria-current')).toBe('true')
  expect(container.querySelector('header button[title="/data/project"]')?.textContent).toContain('/data/project')
  await flush(() => recent.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true })))
  expect(recent.getAttribute('aria-expanded')).toBe('false')
  expect(document.activeElement).toBe(recent)
})
