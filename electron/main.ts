import { researchReportFile } from './research-report-file'
import { serviceFetch } from './service-http'
import { stopNativeSearch, nativeSearchService, nativeSearchDetail } from './native-search'
import { configureDesktopLifecycle } from './app-lifecycle'
import { AgentBrowser } from './agent-browser'
import { writeFileAtomic } from './atomic-file'
import { ManualBackendUpdater } from './manual-backend-update'
import { importChatFiles, prepareChatAttachments } from './chat-attachments'
import { startDesktopAgentWorker, desktopRunSnapshot, pendingQueueRequests, type DesktopRun } from './desktop-agent-worker'
import { projectSettings, saveProjectSettings } from './project-contract'
import { ProjectRuns } from './project-runs'
import { app, BrowserWindow, ipcMain, dialog, shell, clipboard, Menu, nativeTheme, globalShortcut, net } from 'electron'
import { setRuntimeDownloadFetch } from './managed-python'
import path from 'path'
import fs from 'fs'
import os from 'os'
import type { FileTreeEntry } from './types'

const SESSION_WRITE_YIELD_EVERY = 12 // yield to event loop every N messages (avoids "app not responding" with huge context)

// Packaged instances share one server port and data directory. A second launch
// focuses the existing app instead of starting a competing model server.
const primaryInstance = configureDesktopLifecycle(app, {
  getWindow: () => mainWindow, stopResources: stopAppResources,
  reportError: error => console.error('[app-stop]', error),
})

nativeTheme.themeSource = 'dark'

// Safety net: a late async callback (download/build progress, worker event, watcher) can try
// to send to the window right as it is being destroyed on quit, throwing
// "Object has been destroyed". That is harmless during teardown but Electron's default
// handler pops a scary "A JavaScript error occurred in the main process" dialog. Swallow
// exactly that benign case; anything else is logged and re-surfaced so real bugs stay visible.
process.on('uncaughtException', (err) => {
  const msg = String(err?.message || err)
  if (/Object has been destroyed|Render frame was disposed|WebContents.*destroyed/i.test(msg)) {
    console.warn('[main] ignored teardown error:', msg)
    return
  }
  console.error('[main] uncaughtException:', err)
})

function isRunningAsLinuxAppImage(): boolean {
  if (process.platform !== 'linux') return false
  return !!process.env.APPIMAGE || !!process.env.APPDIR || /\.AppImage$/i.test(process.argv[0] ?? '')
}

// Force dark GTK theme for native menu bar on Linux
if (process.platform === 'linux') {
  process.env.GTK_THEME = 'Adwaita:dark'
  app.commandLine.appendSwitch('force-dark-mode')
  // AppImage is mounted via FUSE, so Chromium's bundled `chrome-sandbox`
  // cannot be owned by root with mode 4755. Disable only the legacy setuid
  // helper for AppImage builds; Chromium can still use the normal Linux
  // namespace sandbox where the kernel allows it. Full `--no-sandbox` is
  // injected before process start by the AppImage launcher wrapper
  // (build/afterPack.cjs) and handled by the explicit block below.
  if (isRunningAsLinuxAppImage()) {
    app.commandLine.appendSwitch('disable-setuid-sandbox')
  }
}
// Force dark title bar on Windows
if (process.platform === 'win32') {
  app.commandLine.appendSwitch('force-dark-mode')
}

// Disable Chromium GPU compositing/acceleration for the whole app. We ship a plain
// (non-3D, non-video) research UI that gains nothing from GPU rendering, but we run a
// local llama.cpp inference server on the very same machine — often on the same card
// that also drives the display. When Electron's GPU process and llama.cpp both hammer
// that GPU, the NVIDIA driver can trip its display watchdog and log
// "nvidia-modeset: Error while waiting for GPU progress" (a TDR-style hang). Freeing the
// GPU from UI compositing removes that contention and keeps all VRAM/compute for the model.
// Must be called before app is ready.
app.disableHardwareAcceleration()
app.commandLine.appendSwitch('disable-gpu-compositing')

if (process.env.ELECTRON_NO_SANDBOX || process.argv.includes('--no-sandbox')) {
  app.commandLine.appendSwitch('no-sandbox')
  app.commandLine.appendSwitch('disable-gpu-sandbox')
}
import { detectAsync, evaluateVariants, loadModelArch, getArch, applyGpuPreferences, reclaimOwnedGpuMemory, MODEL_FAMILIES } from './resources'
import { desktopCatalog, resolveModelLaunchSelection } from '../model-selection'
import * as modelManager from './model-manager'
import * as serverManager from './server-manager'
import * as config from './config'
import { getBuiltinToolDefinitions } from './tools'
import { ensureWebSearchBackendAsync, getWebSearchStatusAsync } from './searxng'
import { getSourceTracker } from './sources'
import * as embed from './embed'
import * as planner from './planner'
import * as knowledgeIndex from './knowledge-index'
import { corpusStats, getCorpusSelection, setCorpusItemIncluded } from './corpus'
import { evidenceStats } from './evidence'
import { readResearchRunSpec } from './research-workflow'
import { loadIdeas } from './idea-scout'
import { getResearchProfileByPresetId, RESEARCH_PROFILES } from '../research-profiles'
import { parseInferredResearchPatch, buildResearchIntakeRequestBody } from './research-intake-parse'
import {
  runAgent, resetAgent, setWorkspace, cancelAgent,
  createSession, switchSession, listSessions, deleteSession,
  renameSession, getActiveSessionId, initSessions,
  saveUiMessages, getUiMessages, getSessionTask,
  getActiveSession, getSessionSources, getSessionPathForWorker, saveSession as persistSession, isCancelRequested,
  updateSessionFromWorker,
  type SessionInfo, type AgentBridge,
} from './agent'
import {
  listPrompts, savePromptOverride, resetAllPromptOverrides, seedUserPromptsDir,
  migrateLegacyPromptConfig, userPromptsDir,
} from './prompts'
import * as terminalManager from './terminal-manager'
import * as tsService from './ts-service'
import * as pyResolve from './py-resolve'
import * as git from './git'
import * as recentWorkspaces from './recent-workspaces'
import { randomUUID } from 'node:crypto'
import { inspectAgentRecovery, resolveAgentAction, removeQueuedInput } from './durable-run'
import type { ToolInfo, AgentActivity } from './types'
import { isResearchResumeMessage, compactSessionForWorkerResume } from './research-resume'

// Extensions we can preview inline as data URLs. Anything not listed here is treated
// as opaque binary (metadata-only placeholder) or, if unknown, as editable text.
const MIME_BY_EXT: Record<string, string> = {
  png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg', jfif: 'image/jpeg',
  gif: 'image/gif', webp: 'image/webp', bmp: 'image/bmp', ico: 'image/x-icon',
  svg: 'image/svg+xml', avif: 'image/avif', apng: 'image/apng',
  pdf: 'application/pdf',
  mp4: 'video/mp4', m4v: 'video/mp4', webm: 'video/webm', mov: 'video/quicktime',
  mkv: 'video/x-matroska', ogv: 'video/ogg', avi: 'video/x-msvideo',
  mp3: 'audio/mpeg', wav: 'audio/wav', ogg: 'audio/ogg', oga: 'audio/ogg',
  flac: 'audio/flac', m4a: 'audio/mp4', aac: 'audio/aac', opus: 'audio/opus',
}
const MAX_DATA_URL_BYTES = 64 * 1024 * 1024

// The agent watchdog is an INACTIVITY timeout, not a total-runtime cap. A deep
// research run legitimately takes much longer than any fixed budget, so killing it
// on wall-clock time aborts healthy runs mid-flight (the user sees a spurious "stopped
// by user"). Instead we re-arm this timer on every message from the worker (token
// streaming, tool calls/results, status, session updates). It only fires when the
// worker has been genuinely silent — e.g. the inference server or a network fetch hung.
let mainWindow: BrowserWindow | null = null
const desktopRuns = new ProjectRuns<DesktopRun>(4)
function isAgentRunning(): boolean { return desktopRuns.size > 0 }
function emitAgentActivity(activity: AgentActivity): void {
  try { mainWindow?.webContents.send('agent-event', { type: 'agent_activity', activity }) } catch {}
}

const WORKSPACE_CHANGED_DEBOUNCE_MS = 1200
let workspaceChangedTimer: ReturnType<typeof setTimeout> | null = null

function sendQueueRequest(payload: Record<string, unknown>): Promise<void> {
  const run = desktopRuns.get({ workspace: String(payload.workspace), sessionId: String(payload.sessionId) })
  if (!run?.worker || run.cancelRequested) return Promise.reject(new Error('Agent is not running'))
  const worker = run.worker
  const requestId = randomUUID()
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => { pendingQueueRequests.delete(requestId); reject(new Error('Queue acknowledgment timed out; inspect the queue before retrying with the same id')) }, 10000)
    pendingQueueRequests.set(requestId, { worker, resolve, reject, timer })
    try { worker.postMessage({ ...payload, requestId }) } catch (error: any) {
      clearTimeout(timer); pendingQueueRequests.delete(requestId); reject(error)
    }
  })
}

async function inferResearchRequest(payload: any): Promise<{ patch?: Record<string, any>; error?: string }> {
  const message = String(payload?.message ?? '').trim()
  if (!message) return { patch: {} }
  if (!serverManager.isRunning()) return { error: 'llama-server is not running' }
  const profiles = Array.isArray(payload?.profiles) ? payload.profiles : []
  const draft = payload?.draft ?? {}
  const ctrl = new AbortController()
  // A cold 2.5K-token intake plus JSON generation took ~30s on CPU before disk paging.
  const timeout = setTimeout(() => ctrl.abort(), 120_000)
  try {
    const res = await serviceFetch(`${serverManager.llamaApiUrl()}/v1/chat/completions`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      signal: ctrl.signal,
      body: JSON.stringify(buildResearchIntakeRequestBody({
        message,
        draft,
        appLanguage: (payload?.appLanguage ?? config.get('appLanguage')) as 'ru' | 'en',
        profiles,
        currentDate: new Date().toISOString().slice(0, 10),
      })),
    })
    if (!res.ok) return { error: `HTTP ${res.status}` }
    const data = await res.json()
    const msg = data?.choices?.[0]?.message ?? {}
    // Prefer the visible content; fall back to reasoning_content in case the model
    // emitted the JSON there (some thinking templates do this).
    const content = String(msg?.content ?? '') || String(msg?.reasoning_content ?? '')
    // The intake model is the ONLY classifier — no regex/keyword heuristics. It fills
    // researchKind (academic vs general) along with the other parameters; if it omits
    // the field, applyResearchIntakePatch falls back to a safe default (general).
    return parseInferredResearchPatch(content)
  } catch (e: any) {
    return { error: String(e?.message || e) }
  } finally {
    clearTimeout(timeout)
  }
}

function scheduleWorkspaceChangedNotify(): void {
  if (workspaceChangedTimer) clearTimeout(workspaceChangedTimer)
  workspaceChangedTimer = setTimeout(() => {
    workspaceChangedTimer = null
    try { mainWindow?.webContents.send('workspace-files-changed') } catch {}
  }, WORKSPACE_CHANGED_DEBOUNCE_MS)
}

function packagedAgentWorkerPath(): string {
  if (!app.isPackaged) return path.join(__dirname, 'agent-worker.js')
  const worker = path.join(process.resourcesPath, 'app.asar.unpacked', 'dist-electron', 'agent-worker.js')
  const stat = fs.statSync(worker, { throwIfNoEntry: false })
  if (!stat?.isFile() || stat.size === 0) {
    const message = config.get('appLanguage') === 'ru'
      ? 'В установленном приложении отсутствует файл агента. Переустановите приложение из полного установщика.'
      : 'The agent file is missing from this installation. Reinstall the app using the full installer.'
    throw new Error(`${message} (${worker})`)
  }
  return worker
}

/**
 * Restart llama-server so a changed reasoning mode (Thinking/Instruct → --reasoning-budget) takes
 * effect. Reloads the current model with the same ctx/quant. Best-effort: never throws (this is
 * fired from the save-config handler), and surfaces progress through the normal build events.
 */
async function restartServerForReasoningMode(): Promise<void> {
  try {
    if(isAgentRunning()) {
      mainWindow?.webContents.send('build-status',config.get('appLanguage')==='ru'?'Настройки инференса сохранены. Перезапустите модель после завершения активных задач.':'Inference settings saved. Restart the model after active tasks finish.')
      return
    }
    if (!serverManager.isReady()) return
    const modelPath = modelManager.getModelPath()
    if (!modelPath) return
    await serverManager.stop()
    loadModelArch(modelPath)
    const ctxSize = config.get('contextSelectionMode') === 'auto' ? null : config.get('ctxSize')
    await serverManager.startAsync(modelPath, mainWindow ?? undefined, modelManager.getSelectedQuant(), ctxSize)
    await waitForUsableServer()
  } catch (err: any) {
    console.error(`[reasoning-mode] server restart failed: ${err?.message ?? err}`)
    mainWindow?.webContents.send('build-status', `Не удалось применить настройки инференса: ${err?.message ?? err}`)
  }
}

function createMainBridge(win: BrowserWindow): AgentBridge {
  return {
    emit(e) {
      try { win.webContents.send('agent-event', e) } catch {}
    },
    requestApproval(name: string, args: Record<string, any>) {
      return new Promise((resolve) => {
        const id = `approval-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`
        const handler = (_: any, responseId: string, approved: boolean) => {
          if (responseId === id) {
            ipcMain.removeListener('command-approval-response', handler)
            resolve(approved)
          }
        }
        ipcMain.on('command-approval-response', handler)
        try { win.webContents.send('agent-event', { type: 'command_approval', name, args, approvalId: id }) } catch {}
      })
    },
    getConfig() { return config.load() },
    getSession() { return getActiveSession('') },
    saveSession(s) { persistSession(s) },
    getApiUrl() { return serverManager.llamaApiUrl() },
    getCtxSize() { return serverManager.getCtxSize() },
    setCtxSize(n) { serverManager.setCtxSize(n) },
    async queryActualCtxSize() { await serverManager.queryActualCtxSize() },
    isCancelRequested() { return isCancelRequested() },
    notifyWorkspaceChanged() { scheduleWorkspaceChangedNotify() },
  }
}

/**
 * Send an IPC event to the renderer only when the window (and its webContents) is still
 * alive. A `mainWindow?.` null-check is NOT enough: after the window closes, `mainWindow`
 * still points at a *destroyed* BrowserWindow, and touching `.webContents.send` on it throws
 * "Object has been destroyed" — which surfaced as an uncaught-exception dialog on quit.
 */
function sendToRenderer(channel: string, ...args: unknown[]): void {
  const win = mainWindow
  if (!win || win.isDestroyed() || win.webContents.isDestroyed()) return
  try { win.webContents.send(channel, ...args) } catch {}
}

function sendMenuAction(action: string, payload?: unknown) {
  if (payload !== undefined) {
    sendToRenderer('menu-action', action, payload)
  } else {
    sendToRenderer('menu-action', action)
  }
}

function buildAppMenu() {
  const isMac = process.platform === 'darwin'
  const template: Electron.MenuItemConstructorOptions[] = [
    ...(isMac ? [{
      label: app.name,
      submenu: [
        { role: 'about' as const, label: 'О программе' },
        { type: 'separator' as const },
        { role: 'hide' as const },
        { role: 'hideOthers' as const },
        { role: 'unhide' as const },
        { type: 'separator' as const },
        { role: 'quit' as const, label: 'Выход' },
      ],
    }] : []),
    {
      label: 'Файл',
      submenu: [
        {
          label: 'Открыть папку…',
          accelerator: 'CmdOrCtrl+O',
          click: async () => {
            const result = await dialog.showOpenDialog(mainWindow!, {
              title: 'Выберите папку проекта',
              properties: ['openDirectory'],
            })
            if (!result.canceled && result.filePaths[0]) {
              const dir = result.filePaths[0]
              recentWorkspaces.addRecentWorkspace(dir)
              sendMenuAction('open-recent', dir)
              buildAppMenu()
            }
          },
        },
        { type: 'separator' },
        {
          label: 'Недавние',
          submenu: recentWorkspaces.getRecentWorkspaces().length === 0
            ? [{ label: '(нет недавних проектов)', enabled: false }]
            : recentWorkspaces.getRecentWorkspaces().map((dir) => ({
                label: path.basename(dir) || dir,
                click: () => {
                  recentWorkspaces.addRecentWorkspace(dir)
                  sendMenuAction('open-recent', dir)
                  buildAppMenu()
                },
              })),
        },
      ],
    },
    {
      label: 'Агент',
      submenu: [
        { label: 'Новый чат', accelerator: 'CmdOrCtrl+N', click: () => sendMenuAction('new-chat') },
        { type: 'separator' },
        { label: 'Остановить запрос', accelerator: 'Escape', click: () => mainWindow?.webContents.send('menu-action', 'cancel-agent') },
        { label: 'Сброс контекста', accelerator: 'CmdOrCtrl+Shift+Delete', click: () => sendMenuAction('reset-context') },
        { type: 'separator' },
        ...(!isMac ? [
          { role: 'quit' as const, label: 'Выход', accelerator: 'CmdOrCtrl+Q' },
        ] : []),
      ],
    },
    {
      label: 'Настройки',
      submenu: [
        { label: 'Модель и контекст…', click: () => sendMenuAction('settings-model') },
        { label: 'Инструменты…', click: () => sendMenuAction('settings-tools') },
        { label: 'Промпты агента…', click: () => sendMenuAction('settings-prompts') },
        { type: 'separator' },
        {
          label: 'Сбросить всё по умолчанию',
          click: async () => {
            const result = await dialog.showMessageBox(mainWindow!, {
              type: 'warning',
              buttons: ['Отмена', 'Сбросить'],
              defaultId: 0,
              cancelId: 0,
              title: 'Сброс настроек',
              message: 'Все настройки будут сброшены к значениям по умолчанию: квантизация, контекст, промпты, пользовательские инструменты.',
            })
            if (result.response === 1) {
              config.resetToDefaults()
              sendMenuAction('defaults-reset')
            }
          },
        },
      ],
    },
    {
      label: 'Правка',
      submenu: [
        { role: 'undo', label: 'Отменить' },
        { role: 'redo', label: 'Повторить' },
        { type: 'separator' },
        { role: 'cut', label: 'Вырезать' },
        { role: 'copy', label: 'Копировать' },
        { role: 'paste', label: 'Вставить' },
        { role: 'selectAll', label: 'Выделить всё' },
      ],
    },
    {
      label: 'Вид',
      submenu: [
        { label: 'Терминал', accelerator: 'Ctrl+`', click: () => sendMenuAction('toggle-terminal') },
        { label: 'Боковая панель', accelerator: 'CmdOrCtrl+B', click: () => sendMenuAction('toggle-sidebar') },
        { type: 'separator' },
        { role: 'reload', label: 'Перезагрузить' },
        { role: 'toggleDevTools', label: 'Инструменты разработчика' },
        { type: 'separator' },
        { role: 'resetZoom', label: 'Сбросить масштаб' },
        { role: 'zoomIn', label: 'Увеличить' },
        { role: 'zoomOut', label: 'Уменьшить' },
        { type: 'separator' },
        { role: 'togglefullscreen', label: 'Полноэкранный режим' },
      ],
    },
    {
      label: 'Помощь',
      submenu: [
        {
          label: 'GitHub репозиторий',
          click: () => shell.openExternal('https://github.com'),
        },
        { type: 'separator' },
        ...(!isMac ? [
          { role: 'about' as const, label: 'О программе' },
        ] : []),
      ],
    },
  ]

  const menu = Menu.buildFromTemplate(template)
  Menu.setApplicationMenu(menu)
}

function createWindow() {
  buildAppMenu()

  mainWindow = new BrowserWindow({
    width: 1280,
    height: 860,
    minWidth: 800,
    minHeight: 600,
    title: 'One-Click Research Agent',
    backgroundColor: '#09090b',
    darkTheme: true,
    frame: false,
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      // Enables Chromium's built-in PDF viewer so the in-app MediaViewer can render
      // PDFs in an <iframe> (data: URL) instead of forcing a download.
      plugins: true,
    },
  })

  // Drop the reference as soon as the window is gone so every `mainWindow?.` guard across
  // the main process actually short-circuits (otherwise it stays a destroyed object and any
  // late send throws "Object has been destroyed"). Applies to BOTH dev and packaged builds.
  mainWindow.on('closed', () => {
    globalShortcut.unregister('F12')
    globalShortcut.unregister('CommandOrControl+Shift+I')
    mainWindow = null
  })

  if (process.env.VITE_DEV_SERVER_URL) {
    mainWindow.loadURL(process.env.VITE_DEV_SERVER_URL)
    mainWindow.webContents.once('did-finish-load', () => {
      globalShortcut.register('F12', () => mainWindow?.webContents.toggleDevTools())
      globalShortcut.register('CommandOrControl+Shift+I', () => mainWindow?.webContents.toggleDevTools())
    })
  } else {
    mainWindow.loadFile(path.join(__dirname, '../dist/index.html'))
  }
}

app.whenReady().then(() => {
  if (!primaryInstance) return
  setRuntimeDownloadFetch((url,init)=>net.fetch(url,init))
  // Tell the prompt registry where the shipped default prompts live. In dev they
  // sit next to the repo (dist-electron/../prompts); packaged they are copied via
  // electron-builder `extraResources` to <resources>/prompts. Exporting it on the
  // env means the agent worker thread inherits the same path (it has no
  // process.resourcesPath of its own).
  if (!process.env.OCA_PROMPTS_DIR) {
    process.env.OCA_PROMPTS_DIR = app.isPackaged
      ? path.join(process.resourcesPath, 'prompts')
      : path.join(__dirname, '..', 'prompts')
  }
  initSessions()
  // One-time migration of the legacy single-string prompt overrides (config.json)
  // into the file-based prompt registry, then clear the old config fields.
  try {
    migrateLegacyPromptConfig(
      () => ({ systemPrompt: config.get('systemPrompt'), summarizePrompt: config.get('summarizePrompt') }),
      (cleared) => config.save(cleared),
    )
  } catch {}
  registerIpcHandlers()
  createWindow()

  app.on('activate', () => {
    if (BrowserWindow.getAllWindows().length === 0) createWindow()
  })
})

let commandShutdown: Promise<void> | null = null
function stopAppRuns(): Promise<void> {
  return commandShutdown ??= Promise.allSettled(desktopRuns.values().map(async ({ value: run }) => {
    run.cancelRequested = true
    await run.stop?.()
  })).then(() => stopNativeSearch()).finally(() => { commandShutdown = null })
}
function stopAppResources(): Promise<void> {
  return Promise.allSettled([
    Promise.resolve().then(() => terminalManager.killAll()), stopAppRuns(), serverManager.stop(),
  ]).then(results => {
    for (const result of results) if (result.status === 'rejected') console.error('[app-stop]', result.reason)
  })
}

/** Estimate a restart using only currently free memory plus GPU allocations
 * attributed to our own server PID. Other applications are never discounted. */
let recommendationProbe: { binary: string | null; pid: number | null; expires: number; result: ReturnType<typeof detectAsync> } | undefined
function detectForRecommendation(): ReturnType<typeof detectAsync> {
  const binary = serverManager.getServerBinaryPath()
  const pid = serverManager.getServerProcessId()
  if (recommendationProbe?.binary === binary && recommendationProbe.pid === pid && Date.now() < recommendationProbe.expires) return recommendationProbe.result
  const result = detectAsync(binary).then(resources => reclaimOwnedGpuMemory(resources, pid))
  const request = { binary, pid, expires: Infinity, result }
  recommendationProbe = request
  void result.then(() => { request.expires = Date.now() + 2000 }, () => { request.expires = 0 })
  return result
}

async function prepareAppWebSearch(conf: Pick<config.AppConfig, 'webSearchProvider' | 'searxngBaseUrl'> & Partial<Pick<config.AppConfig, 'appLanguage'>>, onProgress?: (label: string) => void) {
  return ensureWebSearchBackendAsync(conf, () => {
    const state = nativeSearchService().snapshot(), detail = nativeSearchDetail(state, conf.appLanguage)
    onProgress?.(detail)
    try { mainWindow?.webContents.send('web-search-progress', { provider: conf.webSearchProvider, dockerAvailable: false, customUrlConfigured: false, effectiveBaseUrl: state.url, healthy: state.phase === 'ready', nativePhase: state.phase, pythonVersion: state.installed ? state.pythonVersion : undefined, detail }) } catch {}
  })
}

async function prepareSelectedModel(forDownload=false) {
  // Disk downloads do not allocate inference memory. Preserve explicit choices
  // even when memory is occupied; modelManager.download validates the catalog.
  const cfg=config.load()
  if(forDownload){
    modelManager.setSelectedQuant(cfg.lastQuant)
    return
  }
  if(serverManager.isRunning())return
  const variants=evaluateVariants(applyGpuPreferences(await detectForRecommendation(),cfg.gpuMode,cfg.gpuIndex))
  const selection=resolveModelLaunchSelection(variants,cfg)
  if(!selection.canAttemptLaunch)throw new Error(config.get('appLanguage')==='ru'?'Выберите поддерживаемую модель и допустимый для неё контекст.':'Choose a supported model and a valid context size.')
  modelManager.setSelectedQuant(selection.quant)
  if(cfg.contextSelectionMode==='auto')config.save({ctxSize:selection.context})
}

async function waitForUsableServer() {
  try {
    await serverManager.waitReady(300,mainWindow ?? undefined)
    mainWindow?.webContents.send('build-status',config.get('appLanguage')==='ru'?'Проверяем первый ответ модели…':'Checking the first model response…')
    await serverManager.validateLoadedModel()
  } catch(error) {
    await serverManager.stop()
    throw error
  }
}

function registerIpcHandlers() {
  ipcMain.handle('detect-resources', () => detectForRecommendation())

  ipcMain.handle('get-model-variants', async (_e, override?: Pick<config.AppConfig, 'gpuMode' | 'gpuIndex'>) => {
    const modelPath = modelManager.getModelPath()
    if (modelPath) loadModelArch(modelPath)
    const cfg = config.load()
    const selectedResources = applyGpuPreferences(
      await detectForRecommendation(),
      override?.gpuMode ?? cfg.gpuMode,
      override?.gpuIndex ?? cfg.gpuIndex,
    )
    const variants = evaluateVariants(selectedResources)
    const pagingStatus = await serverManager.qwen4PagingStatus(selectedResources)
    const canPage = pagingStatus === 'ready' || pagingStatus === 'pending'
    return desktopCatalog(selectedResources, variants, canPage).map(v =>
      v.family === 'qwen4-35b-a3b' ? {...v, pagingStatus, diskContext: canPage ? v.diskContext : undefined} : v)
  })

  ipcMain.handle('get-model-families', () => MODEL_FAMILIES)

  ipcMain.handle(
    'get-web-search-status',
    (_e, override?: Pick<config.AppConfig, 'webSearchProvider' | 'searxngBaseUrl'>) =>
      getWebSearchStatusAsync({
        appLanguage: config.load().appLanguage,
        webSearchProvider: override?.webSearchProvider ?? config.load().webSearchProvider,
        searxngBaseUrl: override?.searxngBaseUrl ?? config.load().searxngBaseUrl,
      }),
  )
  ipcMain.handle(
    'ensure-web-search',
    (_e, override?: Pick<config.AppConfig, 'webSearchProvider' | 'searxngBaseUrl'>) =>
      prepareAppWebSearch({
        appLanguage: config.load().appLanguage,
        webSearchProvider: override?.webSearchProvider ?? config.load().webSearchProvider,
        searxngBaseUrl: override?.searxngBaseUrl ?? config.load().searxngBaseUrl,
      }),
  )

  ipcMain.handle('select-model-variant', (_e, quant: string) => {
    modelManager.setSelectedQuant(quant)
  })

  ipcMain.handle('get-config', () => config.load())

  ipcMain.handle('save-config', async (_e, partial: Partial<config.AppConfig>) => {
    const prev = config.load()
    const launchKeys = ['generationMode', 'reasoningEffort', 'cudaGraphs', 'inferenceUbatch', 'speculativeDraftUbatch', 'speculativeDraftCache', 'speculativeDecoding', 'speculativeDraftTokens', 'dflashDraftTokens', 'speculativeDraftModelPath'] as const
    const modeChanged = launchKeys.some((key) => partial[key] !== undefined && partial[key] !== prev[key])
    if (modeChanged && serverManager.isReady()) {
      serverManager.validateInferenceSettings({ ...prev, ...partial }, modelManager.getSelectedQuant())
    }
    const updated = config.save(partial)
    // These options change server defaults or launch-time speculative decoding.
    // Restart when idle so the loaded model and defaults agree with persisted settings.
    // Restart automatically when it's safe (server up, no agent run in flight). If a run is active
    // the change stays persisted and applies at the next natural (re)start.
    if (modeChanged && serverManager.isRunning() && !isAgentRunning()) {
      void restartServerForReasoningMode()
    }
    return updated
  })

  ipcMain.handle('get-tools', (): ToolInfo[] => {
    const builtins: ToolInfo[] = getBuiltinToolDefinitions(config.load()).map((t: any) => ({
      name: t.function.name,
      description: t.function.description,
      builtin: true,
      enabled: true,
    }))
    const custom: ToolInfo[] = config.get('customTools').map((ct) => ({
      name: ct.name,
      description: ct.description,
      builtin: false,
      enabled: ct.enabled,
      id: ct.id,
      command: ct.command,
      parameters: ct.parameters,
    }))
    return [...builtins, ...custom]
  })

  ipcMain.handle('save-custom-tool', (_e, tool: config.CustomTool) => {
    const tools = config.get('customTools')
    const idx = tools.findIndex((t) => t.id === tool.id)
    if (idx >= 0) tools[idx] = tool
    else tools.push(tool)
    config.set('customTools', tools)
    return tools
  })

  ipcMain.handle('delete-custom-tool', (_e, toolId: string) => {
    const tools = config.get('customTools').filter((t) => t.id !== toolId)
    config.set('customTools', tools)
    return tools
  })

  // Prompt registry: every LLM prompt is a file under `prompts/` with optional
  // user overrides in `~/.one-click-agent/prompts/`.
  ipcMain.handle('list-prompts', () => listPrompts())

  ipcMain.handle('save-prompt', (_e, { id, text }: { id: string; text: string | null }) => {
    savePromptOverride(id, text)
    return listPrompts()
  })

  ipcMain.handle('reset-prompt', (_e, { id }: { id: string }) => {
    savePromptOverride(id, null)
    return listPrompts()
  })

  ipcMain.handle('reset-all-prompts', () => {
    resetAllPromptOverrides()
    return listPrompts()
  })

  ipcMain.handle('open-prompts-dir', async () => {
    const dir = seedUserPromptsDir()
    await shell.openPath(dir)
    return dir
  })

  ipcMain.handle('reset-all-defaults', () => {
    config.resetToDefaults()
  })

  ipcMain.handle('restart-server', async (_e) => {
    if (manualBackendUpdater.busy) throw new Error('Дождитесь завершения обновления llama-server.')
    if(isAgentRunning())throw new Error(config.get('appLanguage')==='ru'?'Сначала завершите или остановите активные задачи: модель используется агентом.':'Finish or stop active tasks before restarting the model.')
    await serverManager.stop()
    if (!serverManager.isReady()) throw new Error('llama-server не установлен')
    await prepareSelectedModel()
    let modelPath = modelManager.getModelPath()
    if (!modelPath) {
      // No file on disk for the currently selected variant — e.g. the user
      // just switched model family in Settings. Download it before restarting
      // so switching "just works" without a separate step.
      if (!mainWindow) throw new Error('No window')
      console.log(`[restart-server] Model not found for quant=${modelManager.getSelectedQuant()}, downloading…`)
      modelPath = await modelManager.download(mainWindow)
    }
    loadModelArch(modelPath)
    const ctxSize = config.get('contextSelectionMode') === 'auto' ? null : config.get('ctxSize')
    console.log(`[restart-server] Requested ctx=${ctxSize}, quant=${modelManager.getSelectedQuant()}, modelPath=${modelPath}`)
    await serverManager.startFromUser(modelPath, mainWindow ?? undefined, modelManager.getSelectedQuant(), ctxSize)
    await waitForUsableServer()
    const actualCtx = serverManager.getCtxSize()
    console.log(`[restart-server] Server ready, actual ctx=${actualCtx}`)
    return { requestedCtx: ctxSize, actualCtx }
  })

  // Bring the llama-server up with the currently selected model + ctx. Shared by the
  // update flow and any future restart path. Returns whether it actually started.
  const bootServer = async (): Promise<boolean> => {
    let modelPath = modelManager.getModelPath()
    if (!modelPath) return false
    loadModelArch(modelPath)
    const ctxSize = config.get('contextSelectionMode') === 'auto' ? null : config.get('ctxSize')
    await serverManager.startAsync(modelPath, mainWindow ?? undefined, modelManager.getSelectedQuant(), ctxSize)
    await waitForUsableServer()
    return true
  }

  ipcMain.handle('get-llama-info', async (_e, checkLatest?: boolean) => {
    const info = await serverManager.getInstalledInfo()
    const latestTag = checkLatest ? await serverManager.getLatestReleaseTag() : null
    return {
      ...info,
      latestTag,
      updateAvailable: Boolean(checkLatest && latestTag && info.tag && latestTag !== info.tag),
    }
  })

  const manualBackendUpdater = new ManualBackendUpdater({
    hasActiveTasks: isAgentRunning, isRunning: serverManager.isRunning,
    stop: serverManager.stop,
    install: async (cudaOnly) => {
      if (!mainWindow) throw new Error('No window')
      return serverManager.updateBinary(mainWindow,cudaOnly)
    },
    restart: bootServer,
  })
  // Only an explicit user action calls this IPC. Preserve whether the server was on.
  ipcMain.handle('update-llama', (_e, target) => manualBackendUpdater.run(target === 'cuda'))

  // Window control handlers (frameless window)
  ipcMain.on('win-minimize', () => mainWindow?.minimize())
  ipcMain.on('win-maximize', () => {
    if (mainWindow?.isMaximized()) mainWindow.unmaximize()
    else mainWindow?.maximize()
  })
  ipcMain.on('win-close', () => mainWindow?.close())
  ipcMain.handle('win-is-maximized', () => mainWindow?.isMaximized() ?? false)

  ipcMain.handle('get-status', async () => {
    const running = serverManager.isRunning()
    const modelPath = modelManager.getModelPath()
    return {
      serverRunning: running,
      modelDownloaded: Boolean(modelPath),
      modelPath,
      llamaReady: serverManager.isReady(),
      serverHealth: running ? await serverManager.health() : { status: 'stopped' },
    }
  })

  ipcMain.handle('download-model', async () => {
    if (!mainWindow) throw new Error('No window')
    await prepareSelectedModel(true)
    return modelManager.download(mainWindow)
  })

  ipcMain.handle('ensure-llama', async () => {
    if (manualBackendUpdater.busy) throw new Error('Дождитесь завершения обновления llama-server.')
    if (!mainWindow) throw new Error('No window')
    await serverManager.ensureBinary(mainWindow)
  })

  ipcMain.handle('start-server', async () => {
    if (manualBackendUpdater.busy) throw new Error('Дождитесь завершения обновления llama-server.')
    await prepareSelectedModel()
    let modelPath = modelManager.getModelPath()
    if (!modelPath && config.get('modelSelectionMode')==='auto' && mainWindow) modelPath=await modelManager.download(mainWindow)
    if (!modelPath) throw new Error('Модель не скачана')
    if (!serverManager.isReady()) throw new Error('llama-server не установлен')
    loadModelArch(modelPath)
    const ctxSize = config.get('contextSelectionMode') === 'auto' ? null : config.get('ctxSize')
    await serverManager.startFromUser(modelPath, mainWindow ?? undefined, modelManager.getSelectedQuant(), ctxSize)
    await waitForUsableServer()
  })

  ipcMain.handle('stop-server', async () => {
    await serverManager.stop()
  })

  ipcMain.handle('auto-setup', async () => {
    if (manualBackendUpdater.busy) throw new Error('Дождитесь завершения обновления llama-server.')
    if (!mainWindow) throw new Error('No window')

    if (!serverManager.isReady()) {
      await serverManager.ensureBinary(mainWindow)
    }

    if (!serverManager.isRunning()) await prepareSelectedModel()
    let modelPath = modelManager.getModelPath()
    if (!modelPath) {
      modelPath = await modelManager.download(mainWindow)
    }

    if (!serverManager.isRunning()) {
      loadModelArch(modelPath)
      const ctxSize = config.get('contextSelectionMode') === 'auto' ? null : config.get('ctxSize')
      const quant = modelManager.getSelectedQuant()
      console.log(`[auto-setup] Starting server: quant=${quant}, ctx=${ctxSize}`)
      await serverManager.startAsync(modelPath, mainWindow ?? undefined, quant, ctxSize)
      await waitForUsableServer()
      console.log(`[auto-setup] Server ready, actual ctx=${serverManager.getCtxSize()}`)
    } else {
      console.log(`[auto-setup] Server already running, ctx=${serverManager.getCtxSize()}`)
    }
  })

  ipcMain.handle('send-message', async (_e, msg: string, workspace: string, sessionId?: string, requestId?: string) => {
    if (manualBackendUpdater.busy) return 'Error: Дождитесь завершения обновления llama-server.'
    if (!mainWindow) throw new Error('No window')
    const sessionRaw = getActiveSession(workspace)
    if (sessionId && sessionRaw.id !== sessionId) return 'Error: Выбран другой чат. Повторите отправку в нужном чате.'
    const target = { workspace, sessionId: sessionRaw.id }
    return new Promise<string>(resolve => {
      const run: DesktopRun = { runId: typeof requestId === 'string' && /^[a-zA-Z0-9_-]{1,128}$/.test(requestId) ? requestId : randomUUID(), startedAt: Date.now(), worker: null, resolve, approvals: new Set(), cancelRequested: false }
      try { desktopRuns.reserve(target, run) } catch (error: any) { resolve('Error: ' + error.message); return }
      setImmediate(async () => {
        try {
          const session = isResearchResumeMessage(msg) ? compactSessionForWorkerResume(sessionRaw) : sessionRaw
          const sessionPath = getSessionPathForWorker(workspace, session.id)
          fs.mkdirSync(path.dirname(sessionPath), { recursive: true })
          // Serialize all durable task fields, not just the chat message subset.
          writeFileAtomic(sessionPath, JSON.stringify(session))
          if (run.cancelRequested || !mainWindow || mainWindow.isDestroyed()) { desktopRuns.release(target, run); resolve('Canceled'); return }
          const workerPath = packagedAgentWorkerPath()
          const agentBrowser = new AgentBrowser(), runConfig = config.load()
          startDesktopAgentWorker(target, run, { message: msg, workspace, config: { ...runConfig, diskBackedInference: serverManager.isDiskBacked() }, apiUrl: serverManager.llamaApiUrl(), ctxSize: serverManager.getCtxSize() || 32768, sessionPath }, {
            workerPath,
            browserAction: args => agentBrowser.action(args),
            ensureWebSearch: progress => prepareAppWebSearch(runConfig, progress),
            emit: event => { try { mainWindow?.webContents.send('agent-event', event) } catch {} },
            addApproval: handler => { ipcMain.on('command-approval-response', handler) },
            removeApproval: handler => { ipcMain.removeListener('command-approval-response', handler) },
            saveSession: updateSessionFromWorker,
            notifyWorkspaceChanged: scheduleWorkspaceChangedNotify,
            queryCtxSize: async () => { await serverManager.queryActualCtxSize().catch(() => {}); return serverManager.getCtxSize() || 32768 },
            release: () => { agentBrowser.close(); desktopRuns.release(target, run) },
          })
        } catch (error: any) { desktopRuns.release(target, run); resolve(`Error: Не удалось запустить agent worker: ${error.message}`) }
      })
    })
  })
  ipcMain.handle('cancel-agent', (_e, workspace: string, sessionId: string) => {
    if (!workspace || !sessionId) throw new Error('Specify the project and conversation to cancel')
    const run = desktopRuns.get({ workspace, sessionId })
    if (run) { run.cancelRequested = true; run.worker?.postMessage({ type: 'cancel' }) }
  })
  ipcMain.handle('list-agent-runs', () => desktopRuns.values().map(({ target, value }) => desktopRunSnapshot(target, value)))
  ipcMain.handle('get-project-settings', (_e, workspace: string) => projectSettings(workspace))
  ipcMain.handle('save-project-settings', (_e, workspace: string, instructions: string, settings: string) => {
    if (desktopRuns.workspaceBusy(workspace)) throw new Error('Остановите задачу этого проекта перед изменением правил.')
    return saveProjectSettings(workspace, instructions, settings)
  })

  ipcMain.handle('reset-agent', (_e, workspace: string) => { if (desktopRuns.has({ workspace, sessionId: getActiveSessionId(workspace) ?? '' })) throw new Error('Stop this run first'); return resetAgent(workspace) })

  ipcMain.handle('enqueue-agent-input', async (_e, workspace: string, sessionId: string, text: string, mode: string, id: string) => {
    if (!desktopRuns.has({ workspace, sessionId }) || !['steer', 'followup'].includes(mode)) throw new Error('Invalid target conversation or queue mode')
    if (typeof text !== 'string' || !text.trim() || typeof id !== 'string' || !id) throw new Error('Invalid queued message')
    await sendQueueRequest({ type: 'enqueue', text, mode, id, workspace, sessionId })
    return id
  })
  ipcMain.handle('get-agent-task', (_e, workspace: string, sessionId: string) => getSessionTask(workspace, sessionId))
  ipcMain.handle('get-agent-recovery', (_e, workspace: string, sessionId: string) => ({ ...inspectAgentRecovery(workspace, sessionId), canReview: !desktopRuns.has({ workspace, sessionId }) }))
  ipcMain.handle('resolve-agent-action', (_e, workspace: string, sessionId: string, id: string, status: 'completed' | 'not_executed', explanation: string) => {
    if (desktopRuns.has({ workspace, sessionId })) throw new Error('Stop this run before resolving recovery')
    resolveAgentAction(workspace, sessionId, id, status, explanation)
  })
  ipcMain.handle('remove-agent-input', async (_e, workspace: string, sessionId: string, id: string) => {
    if (desktopRuns.has({ workspace, sessionId })) {
      await sendQueueRequest({ type: 'remove-queued', id, workspace, sessionId })
    } else removeQueuedInput(workspace, sessionId, id)
  })

  // Research / sources / plan / knowledge-index IPC
  ipcMain.handle('get-session-sources', (_e, workspace: string, sessionId: string) => {
    if (!workspace || !sessionId) return []
    return getSessionSources(workspace, sessionId)
  })

  ipcMain.handle('get-research-plan', (_e, workspace: string, outputDir?: string) => {
    if (!workspace) return { items: [], progress: { total: 0, done: 0, pct: 0 } }
    try {
      const items = planner.parsePlan(workspace, outputDir)
      return { items, progress: planner.planProgress(items) }
    } catch { return { items: [], progress: { total: 0, done: 0, pct: 0 } } }
  })

  ipcMain.handle('get-research-profiles', () => RESEARCH_PROFILES)

  ipcMain.handle('infer-research-request', async (_e, payload: any) => inferResearchRequest(payload))

  // Most-recently-updated managed run directory (".research/<ts>_<slug>"), or null.
  const findLatestRunDir = (ws: string): string | null => {
    const root = path.join(ws, '.research')
    if (!fs.existsSync(root)) return null
    const RUN_RE = /^\d{4}-\d{2}-\d{2}_\d{2}-\d{2}-\d{2}_/
    let best: { name: string; mtime: number } | null = null
    let names: string[] = []
    try { names = fs.readdirSync(root) } catch { return null }
    for (const name of names) {
      if (!RUN_RE.test(name)) continue
      try {
        const st = fs.statSync(path.join(root, name, 'run.json'))
        if (st.isFile() && (!best || st.mtimeMs > best.mtime)) best = { name, mtime: st.mtimeMs }
      } catch {}
    }
    return best ? `.research/${best.name}` : null
  }

  ipcMain.handle('get-research-dashboard', (_e, workspace: string, requestedOutputDir?: string) => {
    const profile = getResearchProfileByPresetId(config.get('selectedPreset'))
    const emptyCorpus = { total: 0, primary: 0, selected: 0, rejected: 0, needsReview: 0, queuedFullText: 0, read: 0, failed: 0, withDoi: 0, withArxiv: 0, selectedRead: 0, highPriority: 0, highPriorityRead: 0 }
    const base: any = {
      profile,
      run: null,
      plan: { total: 0, done: 0, pct: 0 },
      planItems: [] as Array<{ id: string; text: string; done: boolean; level: number }>,
      corpus: emptyCorpus,
      selectedSources: [] as any[],
      evidence: { total: 0, supported: 0, contested: 0, unsupported: 0, needsReview: 0 },
      quality: { blockers: [] as string[] },
      ideas: 0,
      index: { chunks: 0, docs: 0, hasVectors: false },
    }
    if (!workspace) return base

    // Read blockers from a specific run/root quality-gates.json (dir = folder containing it).
    const qualityFrom = (dir: string) => {
      try {
        const p = path.join(dir, 'quality-gates.json')
        if (!fs.existsSync(p)) return [] as string[]
        const data = JSON.parse(fs.readFileSync(p, 'utf-8'))
        return (data.results || []).filter((r: any) => !r.passed)
          .flatMap((r: any) => (r.blockers || []).map((b: string) => `${r.gate}: ${b}`)).slice(0, 8)
      } catch { return [] as string[] }
    }

    try { base.ideas = loadIdeas(workspace).length } catch {}
    try { base.index = knowledgeIndex.indexStats(workspace) } catch {}

    // Dashboard now reflects the ACTIVE (latest) managed run's per-run directory, where
    // artifacts actually live — the old code read the shared .research root, which managed
    // runs never write to, so every metric was permanently 0.
    if (requestedOutputDir && (!/^\.research\/[A-Za-z0-9_.\-/]+$/.test(requestedOutputDir) || requestedOutputDir.split('/').includes('..'))) throw new Error('Invalid research output directory')
    const outputDir = requestedOutputDir || findLatestRunDir(workspace)
    try {
      const items = planner.parsePlan(workspace, outputDir ?? undefined)
      base.plan = planner.planProgress(items)
      // Flatten the plan tree so the dashboard can render the same Q1..Qn sub-questions the user
      // sees in the chat, with their live done/pending status.
      const flatPlan: Array<{ id: string; text: string; done: boolean; level: number }> = []
      const walkPlan = (list: typeof items) => {
        for (const it of list) {
          flatPlan.push({ id: it.id, text: it.text, done: it.done, level: it.level })
          if (it.children?.length) walkPlan(it.children)
        }
      }
      walkPlan(items)
      base.planItems = flatPlan
      base.corpus = corpusStats(workspace, outputDir ?? undefined)
      // Selected sources with links so the user can open and read them in a browser while the run
      // is still in progress (non-blocking review).
      try { base.selectedSources = getCorpusSelection(workspace, outputDir ?? undefined, 60) } catch {}
      base.evidence = evidenceStats(workspace, outputDir ?? undefined)
      if (outputDir) {
        const runDir = path.join(workspace, outputDir)
        base.quality = { blockers: qualityFrom(runDir) }
        let spec: any = null
        try { spec = readResearchRunSpec(workspace, outputDir) } catch {}
        if (spec) {
          const gateScores = spec.gateScores ?? {}
          base.run = {
            outputDir,
            ...researchReportFile(runDir),
            topic: spec.topic ?? (() => { try { return planner.planQuestion(workspace, outputDir) } catch { return null } })(),
            state: spec.state,
            lastTool: spec.lastTool ?? null,
            updatedAt: spec.updatedAt,
            downgradedGates: spec.downgradedGates ?? [],
            gates: Object.keys(gateScores).map((gate) => ({
              gate,
              score: gateScores[gate],
              downgraded: (spec.downgradedGates ?? []).includes(gate),
              failing: (spec.lastGateFailures ?? []).some((f: any) => f.gate === gate),
            })),
          }
        }
      } else {
        base.quality = { blockers: qualityFrom(path.join(workspace, '.research')) }
      }
    } catch {}
    return base
  })

  // Non-blocking source review: toggle a single source in/out of the selected set.
  // The agent run is NOT paused — this just flips screeningStatus in corpus.jsonl.
  ipcMain.handle('research-set-source-included', (_e, workspace: string, outputDir: string, id: string, included: boolean) => {
    if (!workspace || !id) return { ok: false, selected: 0 }
    try {
      return setCorpusItemIncluded(workspace, id, !!included, outputDir || undefined)
    } catch {
      return { ok: false, selected: 0 }
    }
  })

  ipcMain.handle('research-get-source-selection', (_e, workspace: string, outputDir: string) => {
    if (!workspace) return []
    try {
      return getCorpusSelection(workspace, outputDir || undefined)
    } catch {
      return []
    }
  })

  ipcMain.handle('list-research-artifacts', (_e, workspace: string, outputDir?: string) => {
    if (!workspace) return []
    if (outputDir && (!/^\.research\/[A-Za-z0-9_.\-/]+$/.test(outputDir) || outputDir.split('/').includes('..'))) throw new Error('Invalid research output directory')
    const root = path.join(workspace, outputDir || '.research')
    if (!fs.existsSync(root)) return []
    const out: Array<{ relPath: string; size: number; mtime: number; kind: string }> = []
    const walk = (dir: string) => {
      let entries: fs.Dirent[]
      try { entries = fs.readdirSync(dir, { withFileTypes: true }) } catch { return }
      for (const e of entries) {
        const full = path.join(dir, e.name)
        if (e.isDirectory()) walk(full)
        else {
          try {
            const st = fs.statSync(full)
            const ext = path.extname(e.name).toLowerCase()
            const kind = ext === '.md' ? 'markdown'
              : ext === '.pdf' ? 'pdf'
              : ext === '.docx' ? 'docx'
              : ext === '.bib' ? 'bibtex'
              : ext === '.png' || ext === '.jpg' || ext === '.jpeg' || ext === '.gif' || ext === '.webp' ? 'image'
              : ext === '.html' || ext === '.htm' ? 'html'
              : 'other'
            out.push({ relPath: path.relative(workspace, full), size: st.size, mtime: st.mtimeMs, kind })
          } catch {}
        }
      }
    }
    walk(root)
    out.sort((a, b) => b.mtime - a.mtime)
    return out
  })

  // Research Library: list every past run directory under {workspace}/.research with
  // lightweight metadata so the UI can browse, open the report, and delete runs.
  ipcMain.handle('list-research-runs', (_e, workspace: string) => {
    if (!workspace) return []
    const root = path.join(workspace, '.research')
    if (!fs.existsSync(root)) return []
    const RUN_RE = /^(\d{4})-(\d{2})-(\d{2})_(\d{2})-(\d{2})-(\d{2})_/
    let names: string[]
    try { names = fs.readdirSync(root) } catch { return [] }
    const countLines = (dir: string, file: string, filter?: (line: string) => boolean): number => {
      try {
        const lines = fs.readFileSync(path.join(dir, file), 'utf-8').split('\n').filter((l) => l.trim())
        return filter ? lines.filter(filter).length : lines.length
      } catch { return 0 }
    }
    const runs: Array<Record<string, any>> = []
    for (const name of names) {
      const m = name.match(RUN_RE)
      if (!m) continue
      const dir = path.join(root, name)
      let stat: fs.Stats
      try { stat = fs.statSync(dir); if (!stat.isDirectory()) continue } catch { continue }
      const outputDir = `.research/${name}`
      const createdAt = new Date(+m[1], +m[2] - 1, +m[3], +m[4], +m[5], +m[6]).getTime()

      let topic: string | null = null
      try { topic = planner.planQuestion(workspace, outputDir) } catch {}

      let planTotal = 0, planDone = 0
      try { const pr = planner.planProgress(planner.parsePlan(workspace, outputDir)); planTotal = pr.total; planDone = pr.done } catch {}

      runs.push({
        outputDir,
        dirName: name,
        topic: (topic && topic.trim()) || name.replace(RUN_RE, '').replace(/[-_]+/g, ' ').trim() || name,
        createdAt,
        mtime: stat.mtimeMs,
        ...researchReportFile(dir),
        corpusTotal: countLines(dir, 'corpus.jsonl'),
        corpusSelected: countLines(dir, 'corpus.jsonl', (l) => l.includes('"screeningStatus":"selected"')),
        evidenceTotal: countLines(dir, 'evidence.jsonl'),
        planTotal,
        planDone,
      })
    }
    runs.sort((a, b) => b.createdAt - a.createdAt || b.mtime - a.mtime)
    return runs
  })

  // Compact "run graph" snapshot for the activity drawer: the FSM state + transition history
  // + gate health for a managed research run. With no explicit outputDir, picks the most
  // recently updated run that has a run.json. Returns null for non-research sessions (the
  // drawer then shows only the live tool timeline it accumulates from agent events).
  ipcMain.handle('get-run-graph', (_e, workspace: string, outputDir?: string) => {
    if (!workspace) return null
    const root = path.join(workspace, '.research')
    if (!fs.existsSync(root)) return null
    let targetOutputDir = outputDir && String(outputDir).trim() ? String(outputDir).trim() : findLatestRunDir(workspace)
    if (!targetOutputDir) return null
    let spec
    try { spec = readResearchRunSpec(workspace, targetOutputDir) } catch { spec = null }
    if (!spec) return null
    let topic: string | null = spec.topic ?? null
    try { if (!topic) topic = planner.planQuestion(workspace, targetOutputDir) } catch {}
    const gateScores = spec.gateScores ?? {}
    const gates = Object.keys(gateScores).map((gate) => ({
      gate,
      score: gateScores[gate],
      attempts: spec.gateAttempts?.[gate] ?? 0,
      downgraded: (spec.downgradedGates ?? []).includes(gate),
      failing: (spec.lastGateFailures ?? []).some((f) => f.gate === gate),
    }))
    return {
      id: spec.id,
      outputDir: targetOutputDir,
      topic,
      state: spec.state,
      lastTool: spec.lastTool ?? null,
      updatedAt: spec.updatedAt,
      transitions: (spec.transitions ?? []).slice(-40),
      gateFailures: spec.lastGateFailures ?? [],
      gates,
      downgradedGates: spec.downgradedGates ?? [],
    }
  })

  // Delete a research run directory (and all its artifacts) from disk. Hardened: only a
  // well-formed run dir strictly inside {workspace}/.research can be removed.
  ipcMain.handle('delete-research-run', (_e, workspace: string, outputDir: string) => {
    if (!workspace || !outputDir) return { ok: false, error: 'missing args' }
    const root = path.resolve(workspace, '.research')
    const dirName = String(outputDir).replace(/\\/g, '/').split('/').filter(Boolean).pop() || ''
    if (!/^\d{4}-\d{2}-\d{2}_\d{2}-\d{2}-\d{2}_/.test(dirName)) return { ok: false, error: 'not a research run dir' }
    const target = path.resolve(root, dirName)
    const rel = path.relative(root, target)
    if (rel === '' || rel.startsWith('..') || path.isAbsolute(rel)) return { ok: false, error: 'path escapes research root' }
    try {
      fs.rmSync(target, { recursive: true, force: true })
      return { ok: true }
    } catch (e: any) {
      return { ok: false, error: String(e?.message || e) }
    }
  })

  ipcMain.handle('embed-status', () => ({
    isRunning: embed.isRunning(),
    modelDownloaded: embed.isDefaultModelDownloaded(),
    modelPath: embed.getActiveModelPath(),
    defaultModelPath: embed.getDefaultEmbedModelPath(),
    apiUrl: embed.embedApiUrl(),
  }))

  ipcMain.handle('embed-download-model', async (ev) => {
    try {
      const target = await embed.downloadDefaultModel((pct) => {
        try { ev.sender.send('embed-download-progress', pct) } catch {}
      })
      return { ok: true, path: target }
    } catch (e: any) {
      return { ok: false, error: String(e?.message || e) }
    }
  })

  ipcMain.handle('embed-start', async (_e, modelPath?: string) => {
    try { await embed.startEmbedServer(modelPath || undefined); return { ok: true } }
    catch (e: any) { return { ok: false, error: String(e?.message || e), log: embed.getLastLog() } }
  })

  ipcMain.handle('embed-stop', () => {
    embed.stopEmbedServer()
    return { ok: true }
  })

  ipcMain.handle('knowledge-index-stats', (_e, workspace: string) => {
    if (!workspace) return { chunks: 0, docs: 0, hasVectors: false }
    try { return knowledgeIndex.indexStats(workspace) } catch { return { chunks: 0, docs: 0, hasVectors: false } }
  })

  ipcMain.handle('knowledge-index-rebuild', async (ev, workspace: string) => {
    if (!workspace) return { ok: false, error: 'no workspace' }
    try {
      const count = await knowledgeIndex.rebuildIndex(workspace, (done, total) => {
        try { ev.sender.send('knowledge-index-progress', { done, total }) } catch {}
      })
      return { ok: true, chunks: count }
    } catch (e: any) {
      return { ok: false, error: String(e?.message || e) }
    }
  })
  ipcMain.handle('set-workspace', (_e, ws: string) => {
    setWorkspace(ws)
    recentWorkspaces.addRecentWorkspace(ws)
    buildAppMenu()
  })

  // Session management (all workspace-scoped)
  ipcMain.handle('create-session', (_e, workspace: string) => createSession(workspace))
  ipcMain.handle('switch-session', (_e, workspace: string, id: string) => switchSession(workspace, id))
  ipcMain.handle('list-sessions', (_e, workspace: string) => listSessions(workspace))
  ipcMain.handle('delete-session', (_e, workspace: string, id: string) => { if (desktopRuns.has({ workspace, sessionId: id })) throw new Error('Stop this run first'); return deleteSession(workspace, id) })
  ipcMain.handle('rename-session', (_e, workspace: string, id: string, title: string) => renameSession(workspace, id, title))
  ipcMain.handle('get-active-session-id', (_e, workspace: string) => getActiveSessionId(workspace))
  ipcMain.handle('save-ui-messages', (_e, workspace: string, id: string, msgs: any[]) => saveUiMessages(workspace, id, msgs))
  ipcMain.handle('get-ui-messages', (_e, workspace: string, id: string) => getUiMessages(workspace, id))

  ipcMain.handle('get-recent-workspaces', () => recentWorkspaces.getRecentWorkspaces())

  ipcMain.handle('pick-directory', async () => {
    if (!mainWindow) return null
    const result = await dialog.showOpenDialog(mainWindow, {
      properties: ['openDirectory'],
      title: config.get('appLanguage') === 'en' ? 'Choose a project folder' : 'Выберите папку проекта',
    })
    return result.canceled ? null : result.filePaths[0] ?? null
  })

  const IGNORED = new Set([
    'node_modules', '.git', '__pycache__', '.next', '.nuxt',
    'dist', 'build', '.cache', '.venv', 'venv', 'env',
    '.tox', 'coverage', '.nyc_output', '.turbo', 'target',
    'dist-electron', '.one-click-agent',
  ])

  async function readTree(dir: string, depth: number): Promise<FileTreeEntry[]> {
    if (depth <= 0) return []
    let entries: fs.Dirent[]
    try {
      entries = await fs.promises.readdir(dir, { withFileTypes: true })
    } catch {
      return []
    }
    const filtered = entries
      .filter((e) => !IGNORED.has(e.name) && (!e.name.startsWith('.') || e.name === '.research'))
      .sort((a, b) => {
        if (a.isDirectory() !== b.isDirectory()) return a.isDirectory() ? -1 : 1
        return a.name.localeCompare(b.name)
      })
    const out: FileTreeEntry[] = []
    for (const e of filtered) {
      const fullPath = path.join(dir, e.name)
      if (e.isDirectory()) {
        out.push({ name: e.name, path: fullPath, isDir: true, children: await readTree(fullPath, depth - 1) })
      } else {
        out.push({ name: e.name, path: fullPath, isDir: false })
      }
    }
    return out
  }

  ipcMain.handle('list-files', async (_e, workspace: string, dirPath?: string) => {
    const target = dirPath ?? workspace
    if (!target) return []
    return readTree(target, 4)
  })

  ipcMain.handle('git-status', (_e, workspace: string) => git.getStatus(workspace))
  ipcMain.handle('git-numstat', (_e, workspace: string) => git.getNumstat(workspace))
  ipcMain.handle('git-file-at-head', (_e, workspace: string, relativePath: string) => git.getFileContentAtHead(workspace, relativePath))

  ipcMain.handle('import-chat-files', async (event, workspace: string, paths: string[]) => {
    if (!mainWindow || event.sender !== mainWindow.webContents || event.senderFrame !== event.sender.mainFrame) {
      throw new Error('Invalid import sender')
    }
    const results = await importChatFiles(workspace, paths)
    if (results.some(file => file.path)) scheduleWorkspaceChangedNotify()
    return results
  })
  ipcMain.handle('prepare-chat-attachments', (_e, workspace: string, paths: string[]) => prepareChatAttachments(workspace, paths))

  ipcMain.handle('read-file-content', async (_e, filePath: string) => {
    try {
      const [content, stat] = await Promise.all([
        fs.promises.readFile(filePath, 'utf-8'),
        fs.promises.stat(filePath),
      ])
      return { content, size: stat.size, lines: content.split('\n').length }
    } catch (e: any) {
      throw new Error(`Cannot read file: ${e.message}`)
    }
  })

  ipcMain.handle('write-file', async (_e, filePath: string, content: string) => {
    const dir = path.dirname(filePath)
    fs.mkdirSync(dir, { recursive: true })
    await fs.promises.writeFile(filePath, content, 'utf-8')
  })

  // Read a media/binary file as a base64 data URL for in-app preview (images, pdf,
  // audio, video). For non-previewable/oversized files we return metadata only so the
  // renderer can show a placeholder instead of dumping raw bytes into the code editor.
  ipcMain.handle('read-file-data-url', async (_e, filePath: string) => {
    try {
      const stat = await fs.promises.stat(filePath)
      const ext = (filePath.split('.').pop() ?? '').toLowerCase()
      const mime = MIME_BY_EXT[ext] ?? 'application/octet-stream'
      // No preview for unknown binary types; skip reading the body entirely.
      if (mime === 'application/octet-stream') {
        return { dataUrl: null, size: stat.size, mime, tooLarge: false }
      }
      if (stat.size > MAX_DATA_URL_BYTES) {
        return { dataUrl: null, size: stat.size, mime, tooLarge: true }
      }
      const buf = await fs.promises.readFile(filePath)
      return { dataUrl: `data:${mime};base64,${buf.toString('base64')}`, size: stat.size, mime, tooLarge: false }
    } catch (e: any) {
      throw new Error(`Cannot read file: ${e.message}`)
    }
  })

  // Open a file with the OS default application.
  ipcMain.handle('open-path', async (_e, targetPath: string) => {
    return shell.openPath(targetPath)
  })

  ipcMain.handle('ts-get-definition', (_e, workspacePath: string, filePath: string, fileContent: string, line: number, column: number) => {
    return tsService.getDefinition(workspacePath, filePath, fileContent, line, column)
  })
  ipcMain.handle('ts-get-hover', (_e, workspacePath: string, filePath: string, fileContent: string, line: number, column: number) => {
    return tsService.getHover(workspacePath, filePath, fileContent, line, column)
  })
  ipcMain.handle('ts-get-completions', (_e, workspacePath: string, filePath: string, fileContent: string, line: number, column: number) => {
    return tsService.getCompletions(workspacePath, filePath, fileContent, line, column)
  })
  ipcMain.handle('ts-get-diagnostics', (_e, workspacePath: string, filePath: string, fileContent?: string) => {
    return tsService.getDiagnostics(workspacePath, filePath, fileContent)
  })
  ipcMain.handle('py-resolve-module', (_e, workspacePath: string, moduleName: string) => {
    return pyResolve.resolvePythonModule(workspacePath, moduleName)
  })

  // File creation
  ipcMain.handle('create-file', (_e, filePath: string) => {
    const dir = path.dirname(filePath)
    fs.mkdirSync(dir, { recursive: true })
    if (!fs.existsSync(filePath)) {
      fs.writeFileSync(filePath, '', 'utf-8')
    }
  })

  ipcMain.handle('create-directory', (_e, dirPath: string) => {
    fs.mkdirSync(dirPath, { recursive: true })
  })

  // File operations
  ipcMain.handle('rename-file', (_e, oldPath: string, newPath: string) => {
    const dir = path.dirname(newPath)
    fs.mkdirSync(dir, { recursive: true })
    fs.renameSync(oldPath, newPath)
  })

  ipcMain.handle('delete-path', (_e, targetPath: string) => {
    const stat = fs.statSync(targetPath)
    if (stat.isDirectory()) {
      fs.rmSync(targetPath, { recursive: true, force: true })
    } else {
      fs.unlinkSync(targetPath)
    }
  })

  ipcMain.handle('copy-to-clipboard', async (_e, text: string) => {
    await clipboard.writeText(text)
  })

  ipcMain.handle('open-external-url', async (_e, rawUrl: string) => {
    const url = String(rawUrl ?? '').trim()
    let parsed: URL
    try {
      parsed = new URL(url)
    } catch {
      throw new Error('Некорректный URL')
    }
    if (!['http:', 'https:'].includes(parsed.protocol)) {
      throw new Error('Разрешены только http/https ссылки')
    }
    await shell.openExternal(parsed.toString())
  })

  ipcMain.handle('reveal-in-explorer', (_e, targetPath: string) => {
    shell.showItemInFolder(targetPath)
  })

  ipcMain.handle('open-in-terminal-path', (_e, dirPath: string) => {
    if (!mainWindow) throw new Error('No window')
    return terminalManager.create(dirPath, mainWindow)
  })

  // Terminal IPC
  ipcMain.handle('terminal-create', (_e, cwd: string) => {
    if (!mainWindow) throw new Error('No window')
    return terminalManager.create(cwd, mainWindow)
  })

  ipcMain.on('terminal-input', (_e, id: string, data: string) => {
    terminalManager.write(id, data)
  })

  ipcMain.on('terminal-resize', (_e, id: string, cols: number, rows: number) => {
    terminalManager.resize(id, cols, rows)
  })

  ipcMain.on('terminal-kill', (_e, id: string) => {
    terminalManager.kill(id)
  })
}
