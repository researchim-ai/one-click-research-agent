import {effectiveVramSaving, DEFAULT_QUANT, initialGpuIndex, resolveModelSelection, automaticContext, AUTOMATIC_CONTEXT_TARGET, type SelectionMode} from '../../model-selection'
import {ModelSelectionControls, Qwen4MemoryControl} from './ModelSelectionControls'
import { useState, useEffect, useRef, type ReactNode } from 'react'
import type { ModelVariantInfo, ModelFamily, ToolInfo, SystemResources, GpuMode, WebSearchStatus } from '../../electron/types'
import type { AppConfig, AppLanguage, CustomTool, WebSearchProvider } from '../../electron/config'
import { DEFAULT_PRESET_ID, RESEARCH_PRESETS, type ResearchPresetId } from '../../research-presets'
import { getResearchProfileByPresetId } from '../../research-profiles'
import { gpuMemoryRecoveryText } from '../../gpu-launch-errors'
import { setupErrorText } from './SetupBackendUpdate'

interface Props {
  open: boolean
  onClose: () => void
  initialTab?: string
  workspace?: string
  language?: AppLanguage
}

type Tab = 'model' | 'agent' | 'tools' | 'research' | 'prompts'

const CTX_OPTIONS = [
  { value: 1048576, label: '1M' },
  { value: 524288, label: '512K' },
  { value: 262144, label: '262K' },
  { value: 131072, label: '131K' },
  { value: 65536,  label: '65K' },
  { value: 32768,  label: '32K' },
  { value: 24576,  label: '24K' },
  { value: 16384,  label: '16K' },
  { value: 12288,  label: '12K' },
  { value: 8192,   label: '8K' },
  { value: 6144, label: '6K' },
  { value: 4096,   label: '4K' },
]

const BITS_COLOR: Record<number, string> = {
  2: 'text-red-400',
  3: 'text-orange-400',
  4: 'text-yellow-300',
  5: 'text-lime-400',
  6: 'text-emerald-400',
  8: 'text-cyan-400',
}

function formatSize(mb: number, lang: 'ru' | 'en' = 'ru'): string {
  return (mb / 1024).toFixed(1) + (lang === 'ru' ? ' ГБ' : ' GB')
}

function formatCtx(tokens: number): string {
  if (tokens >= 1024) return Math.round(tokens / 1024) + 'K'
  return String(tokens)
}

function variantsForFamily(variants: ModelVariantInfo[], familyId: string): ModelVariantInfo[] {
  return variants.filter((v) => v.family === familyId)
}

function pickQuantForFamily(
  variants: ModelVariantInfo[],
  family: ModelFamily,
  preferredQuant: string,
): string {
  const pool = variantsForFamily(variants, family.id)
  if (pool.length === 0) return preferredQuant
  const preferred = pool.find((v) => v.quant === preferredQuant && v.fits)
  if (preferred) return preferred.quant
  const defaultFit = pool.find((v) => v.quant === family.defaultQuant && (v.fits || family.defaultQuant === DEFAULT_QUANT))
  if (defaultFit) return defaultFit.quant
  return pool.find((v) => v.recommended)?.quant
    ?? pool.find((v) => v.fits)?.quant
    ?? family.defaultQuant
}

function displayQuant(quant: string): string {
  return quant.replace(/^9B-/, '').replace(/^4-/, '').replace(/^27-/, '').replace(/^UD-/, '')
}

function isFullGpuCtx(optionValue: number, selected?: ModelVariantInfo | null): boolean {
  return optionValue <= (selected?.fullGpuMaxCtx ?? 0)
}

function SettingsSection({
  title,
  description,
  children,
}: {
  title: string
  description?: string
  children: ReactNode
}) {
  return (
    <section className="rounded-2xl border border-zinc-800 bg-zinc-900/40 overflow-hidden">
      <div className="px-4 py-3 border-b border-zinc-800 bg-zinc-950/50">
        <div className="text-sm font-medium text-zinc-200">{title}</div>
        {description && <div className="text-[11px] text-zinc-500 mt-1">{description}</div>}
      </div>
      <div className="p-4">{children}</div>
    </section>
  )
}

export function SettingsPanel({ open, onClose, initialTab, workspace = '', language = 'ru' }: Props) {
  const [tab, setTab] = useState<Tab>('model')
  const [cfg, setCfg] = useState<AppConfig | null>(null)
  const [variants, setVariants] = useState<ModelVariantInfo[]>([])
  const [families, setFamilies] = useState<ModelFamily[]>([])
  const [selectedFamilyId, setSelectedFamilyId] = useState<string>('')
  const [resources, setResources] = useState<SystemResources | null>(null)
  const [tools, setTools] = useState<ToolInfo[]>([])
  const [selectedQuant, setSelectedQuant] = useState('')
  const [modelMode,setModelMode]=useState<SelectionMode>('auto')
  const [contextMode,setContextMode]=useState<SelectionMode>('auto')
  const [selectedCtx, setSelectedCtx] = useState<number>(AUTOMATIC_CONTEXT_TARGET)
  const [selectedGpuMode, setSelectedGpuMode] = useState<GpuMode>('single')
  const [selectedGpuIndex, setSelectedGpuIndex] = useState<number>(0)
  const [modelIsRunning,setModelIsRunning]=useState(false)
  const [dirty, setDirty] = useState(false)
  const [saving, setSaving] = useState(false)
  const [loadError, setLoadError] = useState('')
  const [saveError, setSaveError] = useState('')
  const [editingTool, setEditingTool] = useState<CustomTool | null>(null)
  const panelRef = useRef<HTMLDivElement>(null)

  // Agent params state
  const [maxIterations, setMaxIterations] = useState(200)
  const [temperature, setTemperature] = useState(0.3)
  const [generationMode, setGenerationMode] = useState<'thinking' | 'instruct'>('thinking')
  const [idleTimeoutSec, setIdleTimeoutSec] = useState(60)
  const [maxEmptyRetries, setMaxEmptyRetries] = useState(3)
  const [approvalForFileOps, setApprovalForFileOps] = useState(true)
  const [approvalForCommands, setApprovalForCommands] = useState(true)
  const [selectedPreset, setSelectedPreset] = useState<ResearchPresetId>(DEFAULT_PRESET_ID)
  const [externalLinksEnabled, setExternalLinksEnabled] = useState(true)
  const [webSearchProvider, setWebSearchProvider] = useState<WebSearchProvider>('disabled')
  const [searxngBaseUrl, setSearxngBaseUrl] = useState('')
  const [webSearchStatus, setWebSearchStatus] = useState<WebSearchStatus | null>(null)
  const [appLanguage, setAppLanguage] = useState<AppLanguage>(language)
  const [agentDirty, setAgentDirty] = useState(false)

  // Prompts state — the full file-backed prompt registry plus per-prompt drafts.
  const [prompts, setPrompts] = useState<PromptListItem[]>([])
  const [promptDrafts, setPromptDrafts] = useState<Record<string, string>>({})
  const [promptsDirty, setPromptsDirty] = useState(false)

  useEffect(() => {
    if (initialTab) {
      const mapped: Tab =
        initialTab === 'prompts' ? 'prompts'
        : initialTab === 'tools' ? 'tools'
        : initialTab === 'agent' ? 'agent'
        : initialTab === 'research' ? 'research'
        : 'model'
      setTab(mapped)
    }
  }, [initialTab, open])

  useEffect(() => {
    if (!open) return
    setLoadError('')
    Promise.all([
      window.api.getConfig(),
      window.api.detectResources(),
      window.api.getTools(),
      window.api.listPrompts(),
      window.api.getModelFamilies(),
      window.api.getStatus?.(),
    ]).then(async ([c, r, t, p, fams, status]) => {
      const gpuMode = c.gpuMode ?? 'single'
      const gpuIndex = initialGpuIndex(r.gpus,c.gpuIndex)
      const v = await window.api.getModelVariants({ gpuMode, gpuIndex })
      setCfg(c)
      setResources(r)
      setVariants(v)
      setTools(t)
      setFamilies(fams)
      setSelectedGpuMode(gpuMode)
      setSelectedGpuIndex(gpuIndex)
      const initial=resolveModelSelection(v,c)
      setModelIsRunning(Boolean(status?.serverRunning))
      const quant=status?.serverRunning && v.some(x=>x.quant===c.lastQuant) ? c.lastQuant : initial.quant
      setModelMode(initial.modelMode);setContextMode(initial.contextMode)
      setSelectedQuant(quant)
      const activeVariant = v.find((vi: ModelVariantInfo) => vi.quant === quant)
      const familyId = activeVariant?.family
        ?? fams.find((f) => f.recommended)?.id
        ?? fams[0]?.id
        ?? ''
      setSelectedFamilyId(familyId)
      setSelectedCtx(status?.serverRunning && c.ctxSize ? c.ctxSize : initial.context)
      setDirty(false)

      setMaxIterations(c.maxIterations ?? 200)
      setTemperature(c.temperature ?? 0.3)
      setGenerationMode(c.generationMode === 'instruct' ? 'instruct' : 'thinking')
      setIdleTimeoutSec(c.idleTimeoutSec ?? 60)
      setMaxEmptyRetries(c.maxEmptyRetries ?? 3)
      setApprovalForFileOps(c.approvalForFileOps ?? (c as any).approvalRequired ?? true)
      setApprovalForCommands(c.approvalForCommands ?? (c as any).approvalRequired ?? true)
      setSelectedPreset(c.selectedPreset ?? DEFAULT_PRESET_ID)
      setExternalLinksEnabled(c.externalLinksEnabled ?? true)
      setWebSearchProvider(c.webSearchProvider ?? (c.searxngBaseUrl ? 'custom-searxng' : 'disabled'))
      setSearxngBaseUrl(c.searxngBaseUrl ?? '')
      setAppLanguage(c.appLanguage ?? 'ru')
      setWebSearchStatus(await window.api.getWebSearchStatus({
        webSearchProvider: c.webSearchProvider ?? (c.searxngBaseUrl ? 'custom-searxng' : 'disabled'),
        searxngBaseUrl: c.searxngBaseUrl ?? null,
      }))
      setAgentDirty(false)

      setPrompts(p)
      setPromptDrafts(Object.fromEntries(p.map((x) => [x.id, x.text])))
      setPromptsDirty(false)
    }).catch(error => setLoadError(error.message ?? String(error)))
  }, [open])

  const requestClose = () => {
    if (saving) return
    if ((dirty || agentDirty || promptsDirty) && !window.confirm(appLanguage === 'ru' ? 'Есть несохранённые изменения. Закрыть настройки и отменить их?' : 'You have unsaved changes. Close settings and discard them?')) return
    onClose()
  }

  useEffect(() => {
    if (!open) return
    const previous = document.activeElement as HTMLElement | null
    panelRef.current?.focus()
    return () => previous?.focus()
  }, [open, !!cfg])

  useEffect(() => {
    if (!open) return
    function onKey(e: KeyboardEvent) {
      if (e.key === 'Escape') { e.preventDefault(); requestClose() }
      if (e.key === 'Tab' && panelRef.current) {
        const controls = [...panelRef.current.querySelectorAll<HTMLElement>('button:not(:disabled), input:not(:disabled), select:not(:disabled), textarea:not(:disabled), a[href], [tabindex="0"]')].filter(el => el.getClientRects().length > 0)
        const first = controls[0], last = controls[controls.length - 1]
        if (e.shiftKey && (document.activeElement === first || document.activeElement === panelRef.current)) { e.preventDefault(); last?.focus() }
        else if (!e.shiftKey && (document.activeElement === last || document.activeElement === panelRef.current)) { e.preventDefault(); first?.focus() }
      }
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [open, onClose, dirty, agentDirty, promptsDirty, saving, appLanguage])

  useEffect(() => {
    if (!open) return
    let stale = false
    setWebSearchStatus(null)
    window.api.getWebSearchStatus({
      webSearchProvider,
      searxngBaseUrl: searxngBaseUrl.trim() || null,
    }).then(status => { if (!stale) setWebSearchStatus(status) }).catch(() => {})
    return () => { stale = true }
  }, [open, webSearchProvider, searxngBaseUrl])
  useEffect(() => {
    if (!open || webSearchProvider !== 'native-searxng') return
    return window.api.onWebSearchProgress?.(status => { if (status.provider === 'native-searxng') setWebSearchStatus(status) })
  }, [open, webSearchProvider])

  if (!open) return null
  if (!cfg) return <div className="fixed inset-0 z-[200] flex items-center justify-center bg-black/70 p-6" role="dialog" aria-modal="true" aria-label={appLanguage === 'ru' ? 'Настройки' : 'Settings'}><div className="rounded-xl border border-zinc-800 bg-zinc-950 p-6 text-sm text-zinc-300"><p role={loadError ? 'alert' : 'status'}>{loadError || (appLanguage === 'ru' ? 'Загрузка настроек…' : 'Loading settings…')}</p><button className="mt-4 rounded border border-zinc-700 px-3 py-2" onClick={onClose}>{appLanguage === 'ru' ? 'Закрыть' : 'Close'}</button></div></div>

  const currentVariant = variants.find((v) => v.quant === selectedQuant)
  const maxCtx = currentVariant?.diskContext ?? currentVariant?.maxCtx ?? 262144
  const selectableMaxCtx = currentVariant?.selectableMaxCtx ?? maxCtx
  const availableGpus = resources?.gpus ?? []
  const hasMultipleGpus = availableGpus.length > 1

  const refreshVariantsForGpu = async (
    gpuMode: GpuMode,
    gpuIndex: number,
    preferredQuant = selectedQuant,
    preferredCtx = selectedCtx,
    preferredFamilyId = selectedFamilyId,
  ) => {
    const nextVariants = await window.api.getModelVariants({ gpuMode, gpuIndex })
    setVariants(nextVariants)
    const resolved=resolveModelSelection(nextVariants,{lastQuant:preferredQuant,ctxSize:preferredCtx,modelSelectionMode:modelMode,contextSelectionMode:contextMode})
    const nextQuant=resolved.quant
    setSelectedQuant(nextQuant)
    const nextVariant = nextVariants.find((variant) => variant.quant === nextQuant)
    setSelectedCtx(resolved.context)
    if (nextVariant?.family && nextVariant.family !== preferredFamilyId) {
      setSelectedFamilyId(nextVariant.family)
    }
  }

  const handleSave = async () => {
    setSaving(true)
    try {
      await window.api.saveConfig({
        modelSelectionMode:modelMode,contextSelectionMode:contextMode,
        lastQuant: selectedQuant,
        ctxSize: selectedCtx,
        qwen4SaveVram: effectiveVramSaving(currentVariant,cfg.qwen4SaveVram),
        gpuMode: selectedGpuMode,
        gpuIndex: selectedGpuIndex,
      })
      await window.api.selectModelVariant(selectedQuant)
      setDirty(false)
    } catch (e: any) {
      alert((appLanguage === 'ru' ? 'Ошибка: ' : 'Error: ') + setupErrorText(e))
    } finally {
      setSaving(false)
    }
  }

  const handleApplyRestart = async () => {
    setSaving(true)
    try {
      await window.api.saveConfig({
        modelSelectionMode:modelMode,contextSelectionMode:contextMode,
        lastQuant: selectedQuant,
        ctxSize: selectedCtx,
        qwen4SaveVram: effectiveVramSaving(currentVariant,cfg.qwen4SaveVram),
        gpuMode: selectedGpuMode,
        gpuIndex: selectedGpuIndex,
      })
      await window.api.selectModelVariant(selectedQuant)
      const result = await window.api.restartServer()
      setDirty(false)
      if (result?.actualCtx && result.actualCtx < selectedCtx) {
        const msg = appLanguage === 'ru'
          ? `Сервер запущен, но контекст уменьшен: ${Math.round(result.actualCtx / 1024)}K вместо ${Math.round(selectedCtx / 1024)}K (не хватает памяти)`
          : `Server started, but context reduced: ${Math.round(result.actualCtx / 1024)}K instead of ${Math.round(selectedCtx / 1024)}K (not enough memory)`
        alert(msg)
      }
      onClose()
    } catch (e: any) {
      const raw = setupErrorText(e)
      alert((appLanguage === 'ru' ? 'Ошибка: ' : 'Error: ') + gpuMemoryRecoveryText(raw, appLanguage))
    } finally {
      setSaving(false)
    }
  }

  const handleDeleteCustomTool = async (toolId: string) => {
    await window.api.deleteCustomTool(toolId)
    const updated = await window.api.getTools()
    setTools(updated)
  }

  const handleSaveCustomTool = async (tool: CustomTool) => {
    await window.api.saveCustomTool(tool)
    const updated = await window.api.getTools()
    setTools(updated)
    setEditingTool(null)
  }

  const applyPromptList = (list: PromptListItem[]) => {
    setPrompts(list)
    setPromptDrafts(Object.fromEntries(list.map((x) => [x.id, x.text])))
    setPromptsDirty(false)
  }

  const handleSavePrompts = async () => {
    setSaving(true)
    try {
      let latest = prompts
      for (const p of prompts) {
        const draft = promptDrafts[p.id] ?? p.text
        // savePromptOverride removes the override when the draft equals the default.
        if (draft !== p.text) latest = await window.api.savePrompt(p.id, draft)
      }
      applyPromptList(latest)
    } finally {
      setSaving(false)
    }
  }

  const handleResetPrompts = async () => {
    setSaving(true)
    try {
      applyPromptList(await window.api.resetAllPrompts())
    } finally {
      setSaving(false)
    }
  }

  const handleOpenPromptsDir = async () => {
    try { await window.api.openPromptsDir() } catch {}
  }

  const handleResetAllDefaults = async () => {
    setSaving(true)
    try {
      await window.api.resetAllDefaults()
      const [c, r, t, p] = await Promise.all([
        window.api.getConfig(),
        window.api.detectResources(),
        window.api.getTools(),
        window.api.resetAllPrompts(),
      ])
      const gpuMode = c.gpuMode ?? 'single'
      const gpuIndex = initialGpuIndex(r.gpus,c.gpuIndex)
      const v = await window.api.getModelVariants({ gpuMode, gpuIndex })
      setCfg(c)
      setResources(r)
      setVariants(v)
      setTools(t)
      setSelectedGpuMode(gpuMode)
      setSelectedGpuIndex(gpuIndex)
      const initial=resolveModelSelection(v,c)
      const quant=initial.quant
      setModelMode(initial.modelMode);setContextMode(initial.contextMode)
      setSelectedQuant(quant)
      const variant = v.find((entry) => entry.quant === quant)
      const famIdForReset = variant?.family
        ?? families.find((f) => f.recommended)?.id
        ?? families[0]?.id
        ?? ''
      setSelectedFamilyId(famIdForReset)
      setSelectedCtx(initial.context)
      setSelectedPreset(DEFAULT_PRESET_ID)
      setMaxIterations(c.maxIterations ?? 200)
      setTemperature(c.temperature ?? 0.3)
      setGenerationMode(c.generationMode === 'instruct' ? 'instruct' : 'thinking')
      setIdleTimeoutSec(c.idleTimeoutSec ?? 60)
      setMaxEmptyRetries(c.maxEmptyRetries ?? 3)
      setApprovalForFileOps(c.approvalForFileOps ?? true)
      setApprovalForCommands(c.approvalForCommands ?? true)
      setExternalLinksEnabled(c.externalLinksEnabled ?? true)
      setWebSearchProvider(c.webSearchProvider ?? (c.searxngBaseUrl ? 'custom-searxng' : 'disabled'))
      setSearxngBaseUrl(c.searxngBaseUrl ?? '')
      setAppLanguage(c.appLanguage ?? 'ru')
      setWebSearchStatus(await window.api.getWebSearchStatus({
        webSearchProvider: c.webSearchProvider ?? (c.searxngBaseUrl ? 'custom-searxng' : 'disabled'),
        searxngBaseUrl: c.searxngBaseUrl ?? null,
      }))
      setPrompts(p)
      setPromptDrafts(Object.fromEntries(p.map((x) => [x.id, x.text])))
      setDirty(false)
      setAgentDirty(false)
      setPromptsDirty(false)
    } finally {
      setSaving(false)
    }
  }

  const tabs: { key: Tab; label: string }[] = appLanguage === 'ru' ? [
    { key: 'model', label: 'Модель' },
    { key: 'agent', label: 'Агент' },
    { key: 'research', label: 'Исследования' },
    { key: 'tools', label: 'Инструменты' },
    { key: 'prompts', label: 'Промпты' },
  ] : [
    { key: 'model', label: 'Model' },
    { key: 'agent', label: 'Agent' },
    { key: 'research', label: 'Research' },
    { key: 'tools', label: 'Tools' },
    { key: 'prompts', label: 'Prompts' },
  ]

  return (
    <div className="fixed inset-0 z-[200] flex">
      <div className="absolute inset-0 bg-black/60 backdrop-blur-sm" onClick={requestClose} />
      <div
        ref={panelRef}
        role="dialog" aria-modal="true" aria-label={appLanguage === 'ru' ? 'Настройки приложения' : 'Application settings'} tabIndex={-1}
        className="relative ml-auto w-full max-w-4xl h-full outline-none bg-zinc-950 border-l border-zinc-800 flex flex-col shadow-2xl animate-in slide-in-from-right"
      >
        {/* Header */}
        <div className="flex items-center justify-between px-5 py-3 border-b border-zinc-800 shrink-0">
          <h2 className="text-base font-semibold text-zinc-100">{appLanguage === 'ru' ? 'Настройки' : 'Settings'}</h2>
          <button
            onClick={requestClose}
            aria-label={appLanguage === 'ru' ? 'Закрыть настройки' : 'Close settings'}
            className="w-7 h-7 flex items-center justify-center rounded-lg hover:bg-zinc-800 text-zinc-400 hover:text-zinc-100 cursor-pointer transition-colors"
          >
            ✕
          </button>
        </div>

        <div className="flex min-h-0 flex-1 flex-col sm:flex-row">
        <nav aria-label={appLanguage === 'ru' ? 'Разделы настроек' : 'Settings sections'} className="flex shrink-0 overflow-x-auto border-b border-zinc-800 p-2 sm:w-48 sm:flex-col sm:border-b-0 sm:border-r sm:p-3">
          {tabs.map((t) => (
            <button
              key={t.key}
              onClick={() => setTab(t.key)}
              aria-pressed={tab === t.key}
              className={`rounded-lg px-3 py-3 text-left text-sm font-medium transition-colors cursor-pointer shrink-0 ${
                tab === t.key
                  ? 'text-blue-300 bg-blue-500/10'
                  : 'text-zinc-500 hover:text-zinc-300'
              }`}
            >
              {t.label}{((t.key === 'model' && dirty) || (t.key === 'agent' && agentDirty) || (t.key === 'prompts' && promptsDirty)) && <span className="ml-2 text-amber-300" aria-label={appLanguage === 'ru' ? 'Не сохранено' : 'Unsaved'}>●</span>}
              <span className="mt-1 hidden text-[11px] font-normal leading-relaxed text-zinc-500 sm:block">{(appLanguage === 'ru' ? { model: 'Модель, память и движок', agent: 'Поведение, поиск и разрешения', research: 'Источники и локальные знания', tools: 'Доступные действия агента', prompts: 'Инструкции для модели' } : { model: 'Model, memory and runtime', agent: 'Behavior, search and permissions', research: 'Sources and local knowledge', tools: 'Available agent actions', prompts: 'Model instructions' })[t.key]}</span>
            </button>
          ))}
          <p className="mt-auto hidden px-3 pt-6 text-[11px] leading-relaxed text-zinc-500 sm:block">{appLanguage === 'ru' ? 'Настройки приложения общие. Правила конкретного проекта находятся в левой панели проекта.' : 'App settings are shared. Project-specific rules are in the project sidebar.'}</p>
        </nav>

        {/* Content */}
        <div className="min-w-0 flex-1 overflow-y-auto p-5">
          <p className="mb-4 text-xs leading-relaxed text-zinc-500">{tab === 'research' || tab === 'tools' ? (appLanguage === 'ru' ? 'Изменения в этом разделе сохраняются сразу.' : 'Changes in this section are saved immediately.') : (appLanguage === 'ru' ? 'Измените нужные параметры и сохраните их кнопкой внизу.' : 'Adjust parameters, then save them below.')}</p>
          {tab === 'model' && (
            <>
            <ModelSelectionControls unavailableModel={variants.length>0&&!variants.some(v=>v.quant===selectedQuant)} unknownMemory={resources?.gpus.some(g=>g.memoryType==='unknown')} language={appLanguage}
              invalidContext={variants.some(v=>v.quant===selectedQuant)&&!resolveModelSelection(variants,{lastQuant:selectedQuant,ctxSize:selectedCtx,modelSelectionMode:'manual',contextSelectionMode:'manual'}).canAttemptLaunch}
              problem={(!modelIsRunning||dirty)&&variants.length>0&&!resolveModelSelection(variants,{lastQuant:selectedQuant,ctxSize:selectedCtx,modelSelectionMode:'manual',contextSelectionMode:'manual'}).canLaunch}/>
            {selectedFamilyId === 'qwen4-35b-a3b' && <Qwen4MemoryControl availableRamMb={resources?.ramAvailableMb} context={selectedCtx} compact={currentVariant?.compactCuda} language={appLanguage}
              pagingStatus={currentVariant?.pagingStatus} enabled={cfg.qwen4SaveVram === true} onChange={enabled=>{
                setCfg({...cfg,qwen4SaveVram:enabled})
                setModelMode('manual')
                setDirty(true)
              }}/>}
            <ModelTab
              onBackendUpdated={async () => {
                const [r,v] = await Promise.all([window.api.detectResources(),window.api.getModelVariants({gpuMode:selectedGpuMode,gpuIndex:selectedGpuIndex})])
                setResources(r)
                setVariants(v)
              }}
              appLanguage={appLanguage}
              variants={variants}
              families={currentVariant?.compactCuda ? families.filter(f=>f.id===currentVariant.family) : families}
              selectedFamilyId={selectedFamilyId}
              availableGpus={availableGpus}
              hasMultipleGpus={hasMultipleGpus}
              selectedQuant={selectedQuant}
              selectedCtx={selectedCtx}
              selectedGpuMode={selectedGpuMode}
              selectedGpuIndex={selectedGpuIndex}
              maxCtx={maxCtx}
              selectableMaxCtx={selectableMaxCtx}
              onFamilyChange={(familyId) => {
                setModelMode('manual')
                const family = families.find((f) => f.id === familyId)
                if (!family) return
                setSelectedFamilyId(familyId)
                const nextQuant = pickQuantForFamily(variants, family, selectedQuant)
                setSelectedQuant(nextQuant)
                const nextVariant = variants.find((v) => v.quant === nextQuant)
                            if(contextMode==='auto')setSelectedCtx(automaticContext(nextVariant))
                setDirty(true)
              }}
              onQuantChange={(q) => {
                setModelMode('manual')
                setSelectedQuant(q)
                const nextVariant = variants.find((v) => v.quant === q)
                if (nextVariant?.family) setSelectedFamilyId(nextVariant.family)
                if(contextMode==='auto')setSelectedCtx(automaticContext(nextVariant))
                setDirty(true)
              }}
              onCtxChange={(c: number) => { setContextMode('manual');setSelectedCtx(c); setDirty(true) }}
              onGpuModeChange={async (gpuMode) => {
                const nextGpuIndex = availableGpus.some((gpu) => gpu.index === selectedGpuIndex)
                  ? selectedGpuIndex
                  : (availableGpus[0]?.index ?? 0)
                setSelectedGpuMode(gpuMode)
                setSelectedGpuIndex(nextGpuIndex)
                await refreshVariantsForGpu(gpuMode, nextGpuIndex)
                setDirty(true)
              }}
              onGpuIndexChange={async (gpuIndex) => {
                setSelectedGpuIndex(gpuIndex)
                await refreshVariantsForGpu(selectedGpuMode, gpuIndex)
                setDirty(true)
              }}
            />
            <InferenceSettings cfg={cfg} appLanguage={appLanguage} onCfgChange={patch => setCfg(current => current ? { ...current, ...patch } : current)} />
            </>
          )}
          {tab === 'agent' && (
            <AgentTab
              maxIterations={maxIterations}
              temperature={temperature}
              generationMode={generationMode}
              idleTimeoutSec={idleTimeoutSec}
              maxEmptyRetries={maxEmptyRetries}
              approvalForFileOps={approvalForFileOps}
              approvalForCommands={approvalForCommands}
              selectedPreset={selectedPreset}
              externalLinksEnabled={externalLinksEnabled}
              webSearchProvider={webSearchProvider}
              searxngBaseUrl={searxngBaseUrl}
              webSearchStatus={webSearchStatus}
              appLanguage={appLanguage}
              onChange={(field, value) => {
                if (field === 'maxIterations') setMaxIterations(value as number)
                else if (field === 'temperature') setTemperature(value as number)
                else if (field === 'generationMode') setGenerationMode(value as 'thinking' | 'instruct')
                else if (field === 'idleTimeoutSec') setIdleTimeoutSec(value as number)
                else if (field === 'maxEmptyRetries') setMaxEmptyRetries(value as number)
                else if (field === 'approvalForFileOps') setApprovalForFileOps(value as boolean)
                else if (field === 'approvalForCommands') setApprovalForCommands(value as boolean)
                else if (field === 'selectedPreset') setSelectedPreset(value as ResearchPresetId)
                else if (field === 'externalLinksEnabled') setExternalLinksEnabled(value as boolean)
                else if (field === 'webSearchProvider') setWebSearchProvider(value as WebSearchProvider)
                else if (field === 'searxngBaseUrl') setSearxngBaseUrl(value as string)
                else if (field === 'appLanguage') setAppLanguage(value as AppLanguage)
                setAgentDirty(true)
              }}
            />
          )}
          {tab === 'tools' && (
            <ToolsTab
              appLanguage={appLanguage}
              tools={tools}
              editingTool={editingTool}
              onEdit={setEditingTool}
              onSave={handleSaveCustomTool}
              onDelete={handleDeleteCustomTool}
              onCancelEdit={() => setEditingTool(null)}
            />
          )}
          {tab === 'research' && (
            <ResearchTab workspace={workspace} appLanguage={appLanguage} cfg={cfg} onCfgChange={patch => setCfg(current => current ? { ...current, ...patch } : current)} />
          )}
          {tab === 'prompts' && (
            <PromptsTab
              appLanguage={appLanguage}
              prompts={prompts}
              drafts={promptDrafts}
              onEdit={(id, v) => { setPromptDrafts((d) => ({ ...d, [id]: v })); setPromptsDirty(true) }}
              onResetOne={(id) => {
                const def = prompts.find((p) => p.id === id)?.defaultText ?? ''
                setPromptDrafts((d) => ({ ...d, [id]: def }))
                setPromptsDirty(true)
              }}
              onOpenDir={handleOpenPromptsDir}
            />
          )}
        </div>

        </div>
        {saveError && <p role="alert" className="border-t border-red-900 px-5 py-3 text-xs text-red-300">{saveError}</p>}
        {/* Drafts remain visible when switching sections. */}
        {dirty && (
          <div className="border-t border-zinc-800 px-5 py-3 flex items-center gap-3 shrink-0">
            <span className="text-xs text-zinc-500 flex-1">
              {appLanguage === 'ru' ? 'Сервер будет перезапущен с новыми настройками' : 'Server will restart with new settings'}
            </span>
            <button
              onClick={handleApplyRestart}
              disabled={saving}
              className="px-4 py-2 text-sm rounded-lg bg-blue-600 text-white hover:bg-blue-500 cursor-pointer transition-colors disabled:opacity-50"
            >
              {saving ? (appLanguage === 'ru' ? 'Перезапуск…' : 'Restarting…') : (appLanguage === 'ru' ? 'Применить и перезапустить' : 'Apply & restart')}
            </button>
          </div>
        )}

        {agentDirty && (
          <div className="border-t border-zinc-800 px-5 py-3 flex items-center gap-3 shrink-0">
            <span className="text-xs text-zinc-500 flex-1">
              {appLanguage === 'ru' ? 'Агент · изменения для следующего сообщения' : 'Agent · changes for the next message'}
            </span>
            <button
              disabled={saving}
              onClick={async () => {
                setSaving(true); setSaveError('')
                try {
                await window.api.saveConfig({
                  maxIterations,
                  temperature,
                  generationMode,
                  idleTimeoutSec,
                  maxEmptyRetries,
                  approvalForFileOps,
                  approvalForCommands,
                  selectedPreset,
                  externalLinksEnabled,
                  webSearchProvider,
                  searxngBaseUrl: searxngBaseUrl.trim() || null,
                  appLanguage,
                })
                setTools(await window.api.getTools())
                setWebSearchStatus(await window.api.getWebSearchStatus({
                  webSearchProvider,
                  searxngBaseUrl: searxngBaseUrl.trim() || null,
                }))
                setAgentDirty(false)
                } catch (error: any) { setSaveError(error.message ?? String(error)) }
                finally { setSaving(false) }
              }}
              className="px-4 py-2 text-sm rounded-lg bg-blue-600 text-white hover:bg-blue-500 cursor-pointer transition-colors"
            >
              {appLanguage === 'ru' ? 'Сохранить настройки агента' : 'Save agent settings'}
            </button>
          </div>
        )}

        {promptsDirty && (
          <div className="border-t border-zinc-800 px-5 py-3 flex items-center gap-3 shrink-0">
            <span className="text-xs text-zinc-500 flex-1">
              {appLanguage === 'ru' ? 'Промпты применяются к новым сообщениям' : 'Prompts apply to new messages'}
            </span>
            <button
              onClick={handleResetPrompts}
              disabled={saving}
              className="px-4 py-2 text-sm rounded-lg bg-zinc-800 text-zinc-300 hover:bg-zinc-700 cursor-pointer transition-colors disabled:opacity-50"
            >
              {appLanguage === 'ru' ? 'Сбросить все' : 'Reset all'}
            </button>
            <button
              onClick={handleSavePrompts}
              disabled={saving}
              className="px-4 py-2 text-sm rounded-lg bg-blue-600 text-white hover:bg-blue-500 cursor-pointer transition-colors disabled:opacity-50"
            >
              {saving
                ? (appLanguage === 'ru' ? 'Сохранение…' : 'Saving…')
                : (appLanguage === 'ru' ? 'Сохранить промпты' : 'Save prompts')}
            </button>
          </div>
        )}

        {/* Global reset */}
        <div className="border-t border-zinc-800 px-5 py-2 shrink-0">
          <button
            onClick={handleResetAllDefaults}
            disabled={saving}
            className="text-[11px] text-zinc-600 hover:text-red-400 cursor-pointer transition-colors disabled:opacity-50"
          >
            {appLanguage === 'ru' ? 'Сбросить все настройки по умолчанию' : 'Reset all settings to defaults'}
          </button>
        </div>
      </div>
    </div>
  )
}

// ---------------------------------------------------------------------------
// llama.cpp version / update
// ---------------------------------------------------------------------------

export function LlamaUpdateSection({ appLanguage, onUpdated }: { appLanguage: AppLanguage; onUpdated?: () => Promise<void> }) {
  const L = appLanguage === 'ru'
  const [info, setInfo] = useState<{ tag: string | null; latestTag: string | null; updateAvailable: boolean; installed: boolean; variant: string | null; backend: 'cuda' | 'vulkan' | 'metal' | 'cpu'; cpuFallbackDespiteGpu: boolean } | null>(null)
  const [busy, setBusy] = useState(false)
  const [progress, setProgress] = useState('')
  const [done, setDone] = useState<string | null>(null)

  const refresh = async (checkLatest: boolean) => {
    try { setInfo(await window.api.getLlamaInfo(checkLatest)) } catch {}
  }

  useEffect(() => { refresh(true) }, [])

  const handleUpdate = async (target?: 'cuda') => {
    setBusy(true); setDone(null); setProgress('')
    const off = window.api.onBuildStatus((s) => setProgress(s))
    try {
      const r = target ? await window.api.updateLlama(target) : await window.api.updateLlama()
      const restartNote = r.restarted ? (L ? ', сервер перезапущен' : ', server restarted') : (r.wasRunning ? (L ? ', но сервер не поднялся — запустите вручную' : ', but server did not come back — start it manually') : '')
      setDone(target === 'cuda'
        ? (L ? `Установлена сборка CUDA (${r.tag})${restartNote}.` : `CUDA build installed (${r.tag})${restartNote}.`)
        : r.updated
        ? (L ? `Обновлено ${r.previousTag ?? '—'} → ${r.tag}${restartNote}.` : `Updated ${r.previousTag ?? '—'} → ${r.tag}${restartNote}.`)
        : (L ? `Уже последняя версия (${r.tag ?? '—'})${restartNote}.` : `Already the latest version (${r.tag ?? '—'})${restartNote}.`))
      await Promise.all([refresh(true), onUpdated?.()])
    } catch (e: any) {
      setDone((L ? 'Ошибка обновления: ' : 'Update failed: ') + (e?.message ?? e))
    } finally {
      off?.()
      setBusy(false)
    }
  }

  return (
    <SettingsSection
      title={L ? 'Версия llama.cpp' : 'llama.cpp version'}
      description={L ? 'llama-server обновляется только по вашей команде. Кнопка скачает последний доступный релиз с GitHub. Работающий сервер будет перезапущен; выключенный останется выключенным.' : 'llama-server updates only at your request. The button downloads the latest available GitHub release. A running server will restart; a stopped server will remain stopped.'}
    >
      <div className="flex items-center justify-between gap-3 flex-wrap">
        <div className="text-sm text-zinc-300">
          <div>
            {L ? 'Установлено' : 'Installed'}:{' '}
            <span className="font-mono text-zinc-100">{info?.tag ?? (info?.installed ? (L ? 'неизвестно' : 'unknown') : (L ? 'не установлено' : 'not installed'))}</span>
          </div>
          {info?.latestTag && (
            <div className="text-[11px] text-zinc-500 mt-0.5">
              {L ? 'Последняя на GitHub' : 'Latest on GitHub'}: <span className="font-mono">{info.latestTag}</span>
              {info.updateAvailable
                ? <span className="ml-2 text-amber-400">{L ? '● доступно обновление' : '● update available'}</span>
                : (info.tag ? <span className="ml-2 text-emerald-500">{L ? '● актуально' : '● up to date'}</span> : null)}
            </div>
          )}
          {info?.installed && info.variant && (
            <div className="text-[11px] text-zinc-500 mt-0.5">
              {L ? 'Сборка' : 'Build'}: <span className="font-mono">{info.variant}</span>
              {info.backend === 'cpu'
                ? <span className="ml-2 text-zinc-400">{L ? '● CPU' : '● CPU'}</span>
                : <span className="ml-2 text-emerald-500">● {info.backend.toUpperCase()}</span>}
            </div>
          )}
        </div>
        <button
          onClick={() => void handleUpdate()}
          disabled={busy}
          className="px-4 py-2 text-sm rounded-lg bg-blue-600 text-white hover:bg-blue-500 cursor-pointer transition-colors disabled:opacity-50"
        >
          {busy ? (L ? 'Обновление…' : 'Updating…') : (L ? 'Обновить до последней' : 'Update to latest')}
        </button>
      </div>
      {info?.installed && info.variant?.startsWith('win-') && info.backend !== 'cuda' && (
        <div className="mt-3 rounded-lg border border-zinc-700 p-3 text-xs text-zinc-300">
          {info.backend === 'cpu' && <p className="mb-2 text-amber-300">{L ? 'Генерация идёт на процессоре.' : 'Generation runs on the CPU.'}</p>}
          <p>{L ? 'Для видеокарт NVIDIA можно установить CUDA даже при той же версии движка. Если проверка GPU не пройдёт, текущая сборка сохранится.' : 'For NVIDIA GPUs you can install CUDA even at the same engine version. If GPU verification fails, the current build is kept.'}</p>
          <button type="button" disabled={busy} onClick={() => void handleUpdate('cuda')} className="mt-2 px-3 py-2 bg-zinc-700 rounded hover:bg-zinc-600 disabled:opacity-50">
            {L ? 'Установить CUDA для NVIDIA' : 'Install CUDA for NVIDIA'}
          </button>
        </div>
      )}
      {info?.cpuFallbackDespiteGpu && !info.variant?.startsWith('win-') && (
        <p className="mt-3 text-xs text-amber-300">{L ? 'Обнаружена видеокарта, но генерация идёт на процессоре. Проверьте драйвер и обновите движок.' : 'A GPU was detected but generation runs on the CPU. Check the driver and update the engine.'}</p>
      )}
      {busy && progress && <p className="text-xs text-zinc-500 mt-3 font-mono truncate">{progress}</p>}
      {done && <p className="text-xs mt-3 text-zinc-400">{done}</p>}
    </SettingsSection>
  )
}

// ---------------------------------------------------------------------------
// Model & Context tab
// ---------------------------------------------------------------------------

function ModelTab({
  onBackendUpdated, appLanguage, variants, families, selectedFamilyId,
  availableGpus, hasMultipleGpus,
  selectedQuant, selectedCtx, selectedGpuMode, selectedGpuIndex, maxCtx, selectableMaxCtx,
  onFamilyChange, onQuantChange, onCtxChange, onGpuModeChange, onGpuIndexChange,
}: {
  onBackendUpdated: () => Promise<void>
  appLanguage: AppLanguage
  variants: ModelVariantInfo[]
  families: ModelFamily[]
  selectedFamilyId: string
  availableGpus: SystemResources['gpus']
  hasMultipleGpus: boolean
  selectedQuant: string
  selectedCtx: number
  selectedGpuMode: GpuMode
  selectedGpuIndex: number
  maxCtx: number
  selectableMaxCtx: number
  onFamilyChange: (familyId: string) => void
  onQuantChange: (q: string) => void
  onCtxChange: (c: number) => void
  onGpuModeChange: (mode: GpuMode) => void | Promise<void>
  onGpuIndexChange: (index: number) => void | Promise<void>
}) {
  const selectedVariant = variants.find((variant) => variant.quant === selectedQuant) ?? null
  const familyVariants = variantsForFamily(variants, selectedFamilyId)

  return (
    <div className="space-y-6">
      <LlamaUpdateSection appLanguage={appLanguage} onUpdated={onBackendUpdated} />
      {hasMultipleGpus && (
        <SettingsSection
          title={appLanguage === 'ru' ? 'GPU и размещение модели' : 'GPU & model placement'}
          description={appLanguage === 'ru' ? 'Выбери, на какой видеокарте запускать llama.cpp и как распределять слои модели.' : 'Choose which GPU to run llama.cpp on and how to distribute model layers.'}
        >
          <label className="block text-sm font-medium text-zinc-300 mb-3">{appLanguage === 'ru' ? 'Режим GPU' : 'GPU mode'}</label>
          <div className="flex gap-2 mb-3">
            <button
              onClick={() => onGpuModeChange('single')}
              className={`px-3 py-2 text-sm rounded-lg border transition-colors cursor-pointer ${
                selectedGpuMode === 'single'
                  ? 'border-blue-500/50 bg-blue-500/10 text-blue-400'
                  : 'border-zinc-700 text-zinc-400 hover:border-zinc-500'
              }`}
            >
              {appLanguage === 'ru' ? 'Одна GPU' : 'Single GPU'}
            </button>
            <button
              onClick={() => onGpuModeChange('split')}
              className={`px-3 py-2 text-sm rounded-lg border transition-colors cursor-pointer ${
                selectedGpuMode === 'split'
                  ? 'border-amber-500/50 bg-amber-500/10 text-amber-400'
                  : 'border-zinc-700 text-zinc-400 hover:border-zinc-500'
              }`}
            >
              {appLanguage === 'ru' ? 'Все GPU (экспериментально)' : 'All GPUs (experimental)'}
            </button>
          </div>
          <p className="text-xs text-zinc-500 mb-3">
            {appLanguage === 'ru'
              ? 'Для систем с несколькими видеокартами безопаснее запускать llama.cpp на одной карте. Multi-GPU может быть нестабилен и приводить к случайным падениям драйвера.'
              : 'For multi-GPU systems, it is safer to run llama.cpp on a single card. Multi-GPU can be unstable and cause random driver crashes.'}
          </p>
          {selectedGpuMode === 'single' && (
            <div className="space-y-2 rounded-xl border border-zinc-800 p-2">
              {availableGpus.map((gpu) => (
                <button
                  key={gpu.index}
                  onClick={() => onGpuIndexChange(gpu.index)}
                  className={`w-full text-left px-3 py-2.5 rounded-lg border transition-colors cursor-pointer ${
                    selectedGpuIndex === gpu.index
                      ? 'border-blue-500/30 bg-blue-500/10'
                      : 'border-transparent hover:bg-zinc-800/80'
                  }`}
                >
                  <div className="flex items-center justify-between gap-3">
                    <span className="text-sm text-zinc-200">GPU {gpu.index}: {gpu.name}</span>
                    {selectedGpuIndex === gpu.index && <span className="text-blue-400 text-sm">✓</span>}
                  </div>
                  <div className="text-[11px] text-zinc-500 mt-1">
                    {appLanguage === 'ru' ? 'Свободно' : 'Free'} {formatSize(gpu.vramFreeMb, appLanguage)} {appLanguage === 'ru' ? 'из' : 'of'} {formatSize(gpu.vramTotalMb, appLanguage)}
                  </div>
                </button>
              ))}
            </div>
          )}
        </SettingsSection>
      )}

      <SettingsSection
        title={appLanguage === 'ru' ? 'Модель' : 'Model'}
        description={appLanguage === 'ru'
          ? 'Сначала выбери семейство модели — это определяет репозиторий на Hugging Face и набор доступных квантов.'
          : 'First pick a model family — this determines the Hugging Face repository and the set of available quants.'}
      >
        <label className="block text-sm font-medium text-zinc-300 mb-3">{appLanguage === 'ru' ? 'Семейство модели' : 'Model family'}</label>
        <div className="space-y-1 rounded-xl border border-zinc-800 p-1">
          {families.map((fam) => {
            const famVariants = variantsForFamily(variants, fam.id)
            const anyFit = famVariants.some((v) => v.fits)
            const isSel = fam.id === selectedFamilyId
            return (
              <button
                key={fam.id}
                onClick={() => onFamilyChange(fam.id)}
                className={`w-full text-left px-3 py-2.5 rounded-lg flex items-center gap-3 transition-colors cursor-pointer ${
                  isSel
                    ? 'bg-blue-500/15 border border-blue-500/30'
                    : 'hover:bg-zinc-800/80 border border-transparent'
                }`}
              >
                <div className="flex-1 min-w-0">
                  <div className="flex items-center gap-2">
                    <span className="text-sm font-medium text-zinc-200">{fam.label}</span>
                    {famVariants.some(v=>v.recommended) && (
                      <span className="text-[10px] px-1.5 py-0.5 rounded bg-blue-500/20 text-blue-400 font-medium">
                        {appLanguage === 'ru' ? 'рек.' : 'rec.'}
                      </span>
                    )}
                    {!anyFit && (
                      <span className="text-[10px] px-1.5 py-0.5 rounded bg-amber-500/10 text-amber-400 font-medium">
                        {famVariants.some(v => v.diskContext) ? (appLanguage === 'ru' ? 'нужен SSD' : 'SSD required') : appLanguage === 'ru' ? 'мало памяти' : 'tight memory'}
                      </span>
                    )}
                  </div>
                  <div className="text-[11px] text-zinc-500 mt-0.5 truncate">{fam.description}</div>
                </div>
                {isSel && <span className="text-blue-400 shrink-0 text-sm">✓</span>}
              </button>
            )
          })}
        </div>
      </SettingsSection>

      <SettingsSection
        title={appLanguage === 'ru' ? 'Квантизация' : 'Quantization'}
        description={appLanguage === 'ru'
          ? 'Уровень квантования для выбранного семейства. Ниже биты = меньше памяти и качества, выше биты = больше.'
          : 'Quantization level for the selected family. Fewer bits = less memory and quality, more bits = the opposite.'}
      >
        <label className="block text-sm font-medium text-zinc-300 mb-3">{appLanguage === 'ru' ? 'Квантизация модели' : 'Model quantization'}</label>
        <div className="space-y-1 max-h-[360px] overflow-y-auto rounded-xl border border-zinc-800 p-1">
          {familyVariants.length === 0 ? (
            <div className="px-3 py-3 text-sm text-zinc-500">
              {appLanguage === 'ru' ? 'Нет доступных квантов для выбранного семейства.' : 'No available quants for the selected family.'}
            </div>
          ) : familyVariants.map((v) => {
            const isSel = v.quant === selectedQuant
            const colorClass = BITS_COLOR[v.bits] ?? 'text-zinc-400'
            return (
              <button
                key={v.quant}
                aria-pressed={isSel}
                onClick={() => onQuantChange(v.quant)}
                className={`w-full text-left px-3 py-2.5 rounded-lg flex items-center gap-3 transition-colors cursor-pointer ${
                  isSel
                      ? 'bg-blue-500/15 border border-blue-500/30'
                      : 'hover:bg-zinc-800/80 border border-transparent'
                }`}
              >
                <div className={`w-7 text-center text-xs font-bold ${colorClass}`}>
                  {v.bits}b
                </div>
                <div className="flex-1 min-w-0">
                  <div className="flex items-center gap-2">
                    <span className="text-sm font-medium text-zinc-200">
                      {displayQuant(v.quant)}
                    </span>
                    {v.recommended && (
                      <span className="text-[10px] px-1.5 py-0.5 rounded bg-blue-500/20 text-blue-400 font-medium">
                        {appLanguage === 'ru' ? 'рек.' : 'rec.'}
                      </span>
                    )}
                  </div>
                  <div className={`text-[11px] mt-0.5 ${v.fits ? 'text-zinc-500' : 'text-amber-400'}`}>
                    {formatSize(v.sizeMb, appLanguage)}
                    {v.fits && <> · {appLanguage === 'ru' ? 'макс.' : 'max'} ctx {formatCtx(v.maxCtx)} · {v.mode === 'full_gpu' ? 'GPU' : v.mode === 'hybrid' ? 'GPU+CPU' : 'CPU'}</>}
                    {v.diskContext ? (appLanguage === 'ru' ? ' · подгрузка с SSD, скорость зависит от диска' : ' · SSD paging, speed varies') : !v.fits && (appLanguage === 'ru' ? ' · расчёт не подтвердил размещение; можно попробовать' : ' · placement estimate uncertain; launch can be attempted')}
                  </div>
                </div>
                {isSel && <span className="text-blue-400 shrink-0 text-sm">✓</span>}
              </button>
            )
          })}
        </div>
      </SettingsSection>

      <SettingsSection
        title={appLanguage === 'ru' ? 'Контекст' : 'Context'}
        description={appLanguage === 'ru'
          ? 'Управление длиной контекста для выбранной квантизации. Цвета помогают отличить чистый GPU от гибридного режима GPU+CPU.'
          : 'Context length management for the selected quantization. Colors distinguish pure GPU from hybrid GPU+CPU mode.'}
      >
        <label className="block text-sm font-medium text-zinc-300 mb-2">{appLanguage === 'ru' ? 'Размер контекста' : 'Context size'}</label>
        {selectedQuant.startsWith('4-') && <p className="text-xs text-zinc-400 mb-3">{appLanguage === 'ru'
          ? 'Qwen4: n-gram-таблица читается через RAM и mmap с диска; вычислительные слои размещаются на GPU по доступной памяти. Метка GPU относится к вычислительным слоям. Окончательное размещение выбирает llama.cpp при запуске.'
          : 'Qwen4: the n-gram table uses host memory and memory-mapped disk reads; compute layers use available GPU memory. The GPU label refers to compute layers. llama.cpp determines the final placement at startup.'}</p>}
        <p className="text-xs text-zinc-500 mb-3">
          {appLanguage === 'ru' ? 'Рекомендованный максимум для текущей квантизации:' : 'Recommended max for current quantization:'} {maxCtx>0 ? formatCtx(maxCtx) : appLanguage==='ru' ? 'оценка недоступна' : 'estimate unavailable'}
        </p>
        {selectableMaxCtx > maxCtx && (
          <p className="text-xs text-zinc-500 mb-3">
            {appLanguage === 'ru' ? 'Предел контекста модели (не оценка памяти):' : 'Model context limit (not a memory estimate):'} {formatCtx(selectableMaxCtx)}
          </p>
        )}
        {selectedVariant && selectedVariant.fullGpuMaxCtx > 0 && selectedVariant.fullGpuMaxCtx < selectableMaxCtx && (
          <p className="text-xs text-zinc-500 mb-3">
            {appLanguage === 'ru'
              ? <><span className="text-blue-400">Синий</span> = полностью в GPU, <span className="text-amber-400">янтарный</span> = размещение требует проверки; возможен перенос слоёв/KV в RAM.</>
              : <><span className="text-blue-400">Blue</span> = fully in GPU, <span className="text-amber-400">amber</span> = placement needs checking; layers/KV may use RAM.</>}
          </p>
        )}
        <div className="flex flex-wrap gap-2">
          {CTX_OPTIONS.filter((o) => o.value <= selectableMaxCtx).map((opt) => (
            (() => {
              const fullGpu = isFullGpuCtx(opt.value, selectedVariant)
              const isSelected = selectedCtx === opt.value
              return (
            <button
              key={opt.value}
              onClick={() => onCtxChange(opt.value)}
              className={`px-3 py-1.5 text-sm rounded-lg border transition-colors cursor-pointer ${
                isSelected
                  ? fullGpu
                    ? 'border-blue-500/50 bg-blue-500/10 text-blue-400'
                    : 'border-amber-500/50 bg-amber-500/10 text-amber-400'
                  : fullGpu
                    ? 'border-zinc-700 text-zinc-400 hover:border-zinc-500'
                    : 'border-amber-500/20 text-amber-300 hover:border-amber-500/40'
              }`}
            >
              {opt.label}
              {!fullGpu && <span className="ml-2 text-[10px] opacity-80">GPU+CPU</span>}
            </button>
              )
            })()
          ))}
        </div>
      </SettingsSection>
    </div>
  )
}

// ---------------------------------------------------------------------------
// Agent tab
// ---------------------------------------------------------------------------

function AgentTab({
  maxIterations, temperature, generationMode, idleTimeoutSec, maxEmptyRetries, approvalForFileOps, approvalForCommands, selectedPreset, externalLinksEnabled, webSearchProvider, searxngBaseUrl, webSearchStatus, appLanguage, onChange,
}: {
  maxIterations: number
  temperature: number
  generationMode: 'thinking' | 'instruct'
  idleTimeoutSec: number
  maxEmptyRetries: number
  approvalForFileOps: boolean
  approvalForCommands: boolean
  selectedPreset: ResearchPresetId
  externalLinksEnabled: boolean
  webSearchProvider: WebSearchProvider
  searxngBaseUrl: string
  webSearchStatus: WebSearchStatus | null
  appLanguage: AppLanguage
  onChange: (field: string, value: number | boolean | ResearchPresetId | WebSearchProvider | AppLanguage | string) => void
}) {
  const activePreset = RESEARCH_PRESETS.find((preset) => preset.id === selectedPreset) ?? RESEARCH_PRESETS[0]
  const activeProfile = getResearchProfileByPresetId(selectedPreset)
  const t = appLanguage === 'ru' ? {
    agentMode: 'Режим агента',
    agentModeHint: 'По умолчанию работает универсальный research-agent. Пресеты усиливают его под конкретные сценарии.',
    active: 'активен',
    examplesTitle: 'Примеры для текущего режима',
    webSearchTitle: 'Поиск в интернете',
    webSearchDesc: 'Локальный поиск SearXNG без Docker, контейнер Docker или подключение своего сервера.',
    uiTitle: 'Поведение интерфейса',
    uiDesc: 'Локальные UI-опции, влияющие на удобство и безопасность взаимодействия с результатами агента.',
    extLinks: 'Кликабельные внешние ссылки',
    extLinksHint: 'Разрешить переход по `http/https` ссылкам из ответов агента и показывать предупреждение перед открытием браузера',
    genTitle: 'Параметры генерации',
    genDesc: 'Ограничения на длину и характер работы агента во время одного запроса.',
    maxIter: 'Макс. итераций агента',
    maxIterHint: 'Сколько шагов агент может сделать за один запрос',
    temp: 'Температура (вспомогательные вызовы)',
    tempHint: 'Температура для служебных LLM-вызовов (скрининг, суб-агенты, саммари). Ответы самой модели управляются «Режимом генерации» ниже.',
    genModeTitle: 'Режим генерации (Qwen3.8)',
    genModeDesc: 'Набор параметров сэмплинга для ответов модели по рекомендации авторов Qwen3.8. Управляет и режимом рассуждения: Thinking (модель размышляет в <think>) против Instruct (без размышлений, быстрее). Влияет и на обычный чат, и на deep research. Переключение перезагружает модель (~30–60 с), т.к. режим рассуждения задаётся флагом запуска llama-server.',
    thinkingLabel: 'Thinking (рассуждение)',
    thinkingHint: 'Модель сначала рассуждает в <think>, затем отвечает. Лучше для исследований и работы с инструментами. temp 1.0 · top_p 0.95 · top_k 20 · presence 0.0',
    instructLabel: 'Instruct (без рассуждения)',
    instructHint: 'Прямые ответы без блока рассуждений — быстрее. temp 0.7 · top_p 0.80 · top_k 20 · presence 0.5',
    reliabilityTitle: 'Надежность выполнения',
    reliabilityDesc: 'Таймауты и ретраи на случай пустых ответов или зависания модели.',
    idleTimeout: 'Таймаут бездействия (сек)',
    idleTimeoutHint: 'Сколько ждать ответа модели без данных',
    emptyRetries: 'Ретраи при пустом ответе',
    emptyRetriesHint: 'Сколько раз повторять при пустом ответе',
    safetyTitle: 'Подтверждения и безопасность',
    safetyDesc: 'Что агент может делать сразу, а что должен дополнительно согласовать с пользователем.',
    standard: 'Стандартный',
    standardHint: 'Для доверенных проектов. Агент сам редактирует файлы, запускает скрипты, тесты и обучение, устанавливает пакеты в .venv. Код проекта получает ваши права, включая доступ к сети и файлам вне проекта.',
    strict: 'Строгий',
    strictHint: 'Запрашивать разрешение перед каждой командой и изменением файлов. Простые команды просмотра на Linux выполняются в изоляции, если доступен Bubblewrap.',
    legacy: 'Сохранены индивидуальные настройки предыдущей версии. Выберите режим, чтобы заменить их.',
    always: 'В обоих режимах удаление через delete_file и нестандартные команды требуют разрешения. Явное повышение прав через sudo или runas заблокировано.',
    backendStatus: 'Состояние поиска',
    available: 'доступен',
    unavailable: 'недоступен',
    selected: 'выбрано',
    tempLow: '0 (точно)',
    tempHigh: '1.5 (хаотично)',
  } : {
    agentMode: 'Agent mode',
    agentModeHint: 'Default is a universal research agent. Presets enhance it for specific scenarios.',
    active: 'active',
    examplesTitle: 'Examples for current mode',
    webSearchTitle: 'Web Search',
    webSearchDesc: 'Settings for general web search via SearXNG: local managed backend, external instance, and current availability status.',
    uiTitle: 'Interface behavior',
    uiDesc: 'Local UI options affecting convenience and safety when interacting with agent results.',
    extLinks: 'Clickable external links',
    extLinksHint: 'Allow navigation to http/https links from agent responses and show a warning before opening the browser',
    genTitle: 'Generation parameters',
    genDesc: 'Limits on the length and behavior of the agent during a single request.',
    maxIter: 'Max agent iterations',
    maxIterHint: 'How many steps the agent can take per request',
    temp: 'Temperature (auxiliary calls)',
    tempHint: 'Temperature for helper LLM calls (screening, sub-agents, summaries). The model’s own responses are controlled by “Generation mode” below.',
    genModeTitle: 'Generation mode (Qwen3.8)',
    genModeDesc: 'Sampling parameter set for the model’s responses, per the Qwen3.8 authors’ recommendation. Also controls reasoning: Thinking (model reasons inside <think>) vs Instruct (no reasoning, faster). Applies to both regular chat and deep research. Switching reloads the model (~30–60s) because reasoning is set by a llama-server launch flag.',
    thinkingLabel: 'Thinking',
    thinkingHint: 'The model reasons inside <think> first, then answers. Best for research and tool use. temp 1.0 · top_p 0.95 · top_k 20 · presence 0.0',
    instructLabel: 'Instruct (non-thinking)',
    instructHint: 'Direct answers with no reasoning block — faster. temp 0.7 · top_p 0.80 · top_k 20 · presence 0.5',
    reliabilityTitle: 'Execution reliability',
    reliabilityDesc: 'Timeouts and retries for empty responses or model hangs.',
    idleTimeout: 'Idle timeout (sec)',
    idleTimeoutHint: 'How long to wait for model response without data',
    emptyRetries: 'Empty response retries',
    emptyRetriesHint: 'How many times to retry on empty response',
    safetyTitle: 'Approvals & safety',
    safetyDesc: 'What the agent can do immediately vs. what requires user approval.',
    standard: 'Standard',
    standardHint: 'For trusted projects. Automatically edit files, run scripts, tests and training, and install packages in .venv. Project code runs with your permissions, including access to the network and files outside the project.',
    strict: 'Strict',
    strictHint: 'Ask before each shell command and file change. Simple inspections on Linux run in isolation when Bubblewrap is available.',
    legacy: 'Your previous individual settings are preserved. Choose a mode to replace them.',
    always: 'Both modes ask before delete_file and unrecognized shell commands. Explicit elevation through sudo or runas is blocked.',
    backendStatus: 'Backend status',
    available: 'available',
    unavailable: 'unavailable',
    selected: 'selected',
    tempLow: '0 (precise)',
    tempHigh: '1.5 (chaotic)',
  }

  return (
    <div className="space-y-5">
      <SettingsSection
        title={appLanguage === 'ru' ? 'Язык ответов агента' : 'Agent response language'}
        description={appLanguage === 'ru'
          ? 'На каком языке агент будет отвечать и вести исследование.'
          : 'The language the agent will use to respond and conduct research.'}
      >
        <div className="flex gap-2">
          {([
            { id: 'ru' as const, label: 'Русский', flag: '🇷🇺' },
            { id: 'en' as const, label: 'English', flag: '🇬🇧' },
          ]).map((lang) => {
            const selected = appLanguage === lang.id
            return (
              <button
                key={lang.id}
                type="button"
                onClick={() => onChange('appLanguage', lang.id)}
                className={`flex-1 text-left px-3 py-3 rounded-xl border transition-colors cursor-pointer ${
                  selected
                    ? 'border-blue-500/50 bg-blue-500/10'
                    : 'border-zinc-800 bg-zinc-900/50 hover:border-zinc-700'
                }`}
              >
                <div className="flex items-center gap-2">
                  <span className="text-lg">{lang.flag}</span>
                  <span className="text-sm font-medium text-zinc-200">{lang.label}</span>
                  {selected && <span className="text-[10px] px-1.5 py-0.5 rounded bg-blue-500/20 text-blue-400 ml-auto">{appLanguage === 'ru' ? 'активен' : 'active'}</span>}
                </div>
              </button>
            )
          })}
        </div>
      </SettingsSection>

      <SettingsSection
        title={appLanguage === 'ru' ? 'Режим работы агента' : 'Agent mode'}
        description={appLanguage === 'ru'
          ? 'Пресет определяет специализацию агента и подмешивает профильные инструкции в системный промпт.'
          : 'Preset defines the agent specialization and injects domain-specific instructions into the system prompt.'}
      >
        <label className="block text-sm font-medium text-zinc-300 mb-2">{t.agentMode}</label>
        <p className="text-xs text-zinc-500 mb-3">
          {t.agentModeHint}
        </p>
        <div className="space-y-2">
          {RESEARCH_PRESETS.map((preset) => {
            const isSelected = preset.id === selectedPreset
            return (
              <button
                key={preset.id}
                type="button"
                onClick={() => onChange('selectedPreset', preset.id)}
                className={`w-full text-left px-3 py-3 rounded-xl border transition-colors cursor-pointer ${
                  isSelected
                    ? 'border-blue-500/50 bg-blue-500/10'
                    : 'border-zinc-800 bg-zinc-900/50 hover:border-zinc-700'
                }`}
              >
                <div className="flex items-center justify-between gap-3">
                  <div className="text-sm font-medium text-zinc-200">{preset.label}</div>
                  {isSelected && <span className="text-[10px] px-1.5 py-0.5 rounded bg-blue-500/20 text-blue-400">{t.active}</span>}
                </div>
                <p className="text-xs text-zinc-500 mt-1">{preset.summary}</p>
              </button>
            )
          })}
        </div>
        <div className="mt-3 px-3 py-3 rounded-xl border border-zinc-800 bg-zinc-900/40">
          <div className="text-[11px] uppercase tracking-wide text-zinc-500 mb-2">{t.examplesTitle}</div>
          <div className="flex flex-wrap gap-2">
            {activePreset.examples.map((example) => (
              <span key={example} className="px-2 py-1 rounded-lg bg-zinc-800 text-[11px] text-zinc-400">
                {example}
              </span>
            ))}
          </div>
        </div>
        <div className="mt-3 px-3 py-3 rounded-xl border border-zinc-800 bg-zinc-900/40">
          <div className="text-[11px] uppercase tracking-wide text-zinc-500 mb-2">Research Profile</div>
          <div className="text-sm text-zinc-300">{activeProfile.label}</div>
          <p className="text-xs text-zinc-500 mt-1">{activeProfile.description}</p>
          <div className="mt-2 flex flex-wrap gap-1.5">
            {activeProfile.sourceConnectors.slice(0, 8).map((connector) => (
              <span key={connector.id} className="px-2 py-0.5 rounded-md bg-zinc-800 text-[10px] text-zinc-400">
                {connector.label} · {connector.status}
              </span>
            ))}
          </div>
        </div>
      </SettingsSection>

      <SettingsSection
        title={t.webSearchTitle}
        description={t.webSearchDesc}
      >
        <div className="text-sm font-medium text-zinc-200">{appLanguage === 'ru' ? 'Поиск через SearXNG' : 'Web search via SearXNG'}</div>
        <p className="text-xs text-zinc-500 mt-1 mb-3">
          {appLanguage === 'ru'
            ? 'Локальный поиск может работать без Docker: приложение подготовит собственный Python и SearXNG. Также можно выбрать Docker или подключить свой сервер.'
            : 'Local search can run without Docker: the app prepares its own Python and SearXNG. Docker and an existing server are also supported.'}
        </p>
        <div className="space-y-2">
          {(appLanguage === 'ru' ? [
            { id: 'disabled', label: 'Выключено', desc: 'Tool search_web скрыт и агент не использует общий web search.' },
            { id: 'native-searxng', label: 'Локальный поиск без Docker', desc: 'Python и SearXNG установятся автоматически в отдельное окружение приложения. Системный Python не меняется.' },
            { id: 'managed-searxng', label: 'Локальный поиск через Docker', desc: 'Приложение поднимет локальный контейнер при первом поиске.' },
            { id: 'custom-searxng', label: 'Свой сервер SearXNG', desc: 'Подключить уже установленный поиск по URL.' },
          ] : [
            { id: 'disabled', label: 'Disabled', desc: 'The search_web tool is hidden and the agent does not use general web search.' },
            { id: 'native-searxng', label: 'Local search without Docker', desc: 'Python and SearXNG are installed automatically in a private app environment. System Python is unchanged.' },
            { id: 'managed-searxng', label: 'Local search via Docker', desc: 'The app will auto-deploy a local Docker container on first search.' },
            { id: 'custom-searxng', label: 'Existing SearXNG URL', desc: 'Use an already existing compatible backend.' },
          ]).map((option) => {
            const selected = webSearchProvider === option.id
            return (
              <button
                key={option.id}
                type="button"
                onClick={() => onChange('webSearchProvider', option.id)}
                className={`w-full text-left px-3 py-3 rounded-xl border transition-colors cursor-pointer ${
                  selected
                    ? 'border-blue-500/50 bg-blue-500/10'
                    : 'border-zinc-800 bg-zinc-950/40 hover:border-zinc-700'
                }`}
              >
                <div className="flex items-center justify-between gap-3">
                  <div className="text-sm font-medium text-zinc-200">{option.label}</div>
                  {selected && <span className="text-[10px] px-1.5 py-0.5 rounded bg-blue-500/20 text-blue-400">{t.selected}</span>}
                </div>
                <p className="text-xs text-zinc-500 mt-1">{option.desc}</p>
              </button>
            )
          })}
        </div>
        {webSearchProvider === 'custom-searxng' && (
          <>
            <input
              type="text"
              value={searxngBaseUrl}
              onChange={(e) => onChange('searxngBaseUrl', e.target.value)}
              placeholder="http://127.0.0.1:8080"
              className="w-full mt-3 px-3 py-2 bg-zinc-900 border border-zinc-700 rounded-lg text-sm text-zinc-200 focus:border-blue-500 outline-none"
            />
            <div className="text-[11px] text-zinc-600 mt-2">
              {appLanguage === 'ru'
                ? 'Используется endpoint вида /search?format=json. Если URL пустой, backend не будет доступен.'
                : 'Uses the /search?format=json endpoint. If URL is empty, the backend will be unavailable.'}
            </div>
          </>
        )}
        <div className="mt-3 rounded-xl border border-zinc-800 bg-zinc-950/50 px-3 py-3">
          <div className="flex items-center justify-between gap-3">
            <div className="text-xs font-medium text-zinc-300">{t.backendStatus}</div>
            <div className={`text-[11px] ${webSearchStatus?.healthy ? 'text-emerald-400' : 'text-zinc-500'}`}>
              {webSearchStatus?.healthy ? t.available : t.unavailable}
            </div>
          </div>
          <div className="text-[11px] text-zinc-500 mt-2">
            {webSearchStatus?.detail ?? (appLanguage === 'ru' ? 'Проверка статуса...' : 'Checking status...')}
          </div>
          <div className="text-[11px] text-zinc-600 mt-2">
            {webSearchProvider === 'native-searxng' ? `Python: ${webSearchStatus?.pythonVersion ?? (appLanguage === 'ru' ? 'подготовится автоматически' : 'prepared automatically')}` : webSearchProvider === 'managed-searxng' ? `Docker: ${webSearchStatus?.dockerAvailable ? (appLanguage === 'ru' ? 'доступен' : 'available') : (appLanguage === 'ru' ? 'не найден' : 'not found')}` : ''}{webSearchStatus?.effectiveBaseUrl ? ` · URL: ${webSearchStatus.effectiveBaseUrl}` : ''}
          </div>
        </div>
      </SettingsSection>

      <SettingsSection
        title={t.uiTitle}
        description={t.uiDesc}
      >
        <div className="flex items-center justify-between py-2">
          <div>
            <div className="text-sm text-zinc-300">{t.extLinks}</div>
            <div className="text-[11px] text-zinc-600 mt-0.5">{t.extLinksHint}</div>
          </div>
          <button
            onClick={() => onChange('externalLinksEnabled', !externalLinksEnabled)}
            className={`w-11 h-6 rounded-full transition-colors relative cursor-pointer ${externalLinksEnabled ? 'bg-blue-600' : 'bg-zinc-700'}`}
          >
            <div className={`w-4.5 h-4.5 rounded-full bg-white absolute top-[3px] transition-transform ${externalLinksEnabled ? 'translate-x-[22px]' : 'translate-x-[3px]'}`} />
          </button>
        </div>
      </SettingsSection>

      <SettingsSection
        title={t.genModeTitle}
        description={t.genModeDesc}
      >
        <div className="grid grid-cols-1 sm:grid-cols-2 gap-2">
          {([
            { id: 'thinking' as const, label: t.thinkingLabel, hint: t.thinkingHint },
            { id: 'instruct' as const, label: t.instructLabel, hint: t.instructHint },
          ]).map((m) => {
            const active = generationMode === m.id
            return (
              <button
                key={m.id}
                onClick={() => onChange('generationMode', m.id)}
                className={`text-left rounded-xl border p-3 cursor-pointer transition-colors ${
                  active
                    ? 'border-blue-500/60 bg-blue-500/10'
                    : 'border-zinc-800 bg-zinc-900/40 hover:border-zinc-700 hover:bg-zinc-800/50'
                }`}
              >
                <div className="flex items-center gap-2 mb-1">
                  <span className={`inline-block w-2 h-2 rounded-full ${active ? 'bg-blue-400' : 'bg-zinc-600'}`} />
                  <span className={`text-sm font-medium ${active ? 'text-blue-200' : 'text-zinc-200'}`}>{m.label}</span>
                </div>
                <div className="text-[11px] leading-snug text-zinc-500">{m.hint}</div>
              </button>
            )
          })}
        </div>
      </SettingsSection>

      <SettingsSection
        title={t.genTitle}
        description={t.genDesc}
      >
        <div className="space-y-5">
          <div>
            <div className="flex items-center justify-between mb-1.5">
              <label className="text-sm text-zinc-300">{t.maxIter}</label>
              <span className="text-sm font-mono text-zinc-400">{maxIterations}</span>
            </div>
            <input
              type="range" min={10} max={500} step={10} value={maxIterations}
              onChange={(e) => onChange('maxIterations', parseInt(e.target.value))}
              className="w-full accent-blue-500"
            />
            <div className="flex justify-between text-[10px] text-zinc-600 mt-0.5">
              <span>10</span><span>{t.maxIterHint}</span><span>500</span>
            </div>
          </div>

          <div className="pt-1 border-t border-zinc-800">
            <div className="flex items-center justify-between mb-1.5">
              <label className="text-sm text-zinc-300">{t.temp}</label>
              <span className="text-sm font-mono text-zinc-400">{temperature.toFixed(2)}</span>
            </div>
            <input
              type="range" min={0} max={1.5} step={0.05} value={temperature}
              onChange={(e) => onChange('temperature', parseFloat(e.target.value))}
              className="w-full accent-blue-500"
            />
            <div className="flex justify-between text-[10px] text-zinc-600 mt-0.5">
              <span>{t.tempLow}</span><span>{t.tempHint}</span><span>{t.tempHigh}</span>
            </div>
          </div>
        </div>
      </SettingsSection>

      <SettingsSection
        title={t.reliabilityTitle}
        description={t.reliabilityDesc}
      >
        <div className="space-y-5">
          <div>
            <div className="flex items-center justify-between mb-1.5">
              <label className="text-sm text-zinc-300">{t.idleTimeout}</label>
              <span className="text-sm font-mono text-zinc-400">{idleTimeoutSec}{appLanguage === 'ru' ? 'с' : 's'}</span>
            </div>
            <input
              type="range" min={15} max={300} step={5} value={idleTimeoutSec}
              onChange={(e) => onChange('idleTimeoutSec', parseInt(e.target.value))}
              className="w-full accent-blue-500"
            />
            <div className="flex justify-between text-[10px] text-zinc-600 mt-0.5">
              <span>15{appLanguage === 'ru' ? 'с' : 's'}</span><span>{t.idleTimeoutHint}</span><span>300{appLanguage === 'ru' ? 'с' : 's'}</span>
            </div>
          </div>

          <div className="pt-1 border-t border-zinc-800">
            <div className="flex items-center justify-between mb-1.5">
              <label className="text-sm text-zinc-300">{t.emptyRetries}</label>
              <span className="text-sm font-mono text-zinc-400">{maxEmptyRetries}</span>
            </div>
            <input
              type="range" min={1} max={10} step={1} value={maxEmptyRetries}
              onChange={(e) => onChange('maxEmptyRetries', parseInt(e.target.value))}
              className="w-full accent-blue-500"
            />
            <div className="flex justify-between text-[10px] text-zinc-600 mt-0.5">
              <span>1</span><span>{t.emptyRetriesHint}</span><span>10</span>
            </div>
          </div>
        </div>
      </SettingsSection>

      <SettingsSection
        title={t.safetyTitle}
        description={t.safetyDesc}
      >
        {approvalForCommands !== approvalForFileOps && <p className="text-xs text-amber-300 mb-3">{t.legacy}</p>}
        <div className="grid gap-2">
          {[false, true].map(strict => {
            const selected = approvalForFileOps === strict && approvalForCommands === strict
            return <label key={String(strict)} className={`flex gap-3 p-3 border rounded-lg cursor-pointer ${selected ? 'border-blue-500/60 bg-blue-500/10' : 'border-zinc-800 hover:bg-zinc-800/50'}`}>
              <input type="radio" name="agentSafety" className="mt-1 self-start accent-blue-500" checked={selected}
                onChange={() => {
                  onChange('approvalForFileOps', strict)
                  onChange('approvalForCommands', strict)
                }} />
              <span>
                <span className="block text-sm font-medium text-zinc-100">{strict ? t.strict : t.standard}</span>
                <span className="block mt-1 text-xs leading-relaxed text-zinc-400">{strict ? t.strictHint : t.standardHint}</span>
              </span>
            </label>
          })}
        </div>
        <p className="mt-3 text-xs leading-relaxed text-zinc-400">{t.always}</p>
      </SettingsSection>
    </div>
  )
}

// ---------------------------------------------------------------------------
// Tools tab
// ---------------------------------------------------------------------------

function ToolsTab({
  appLanguage, tools, editingTool,
  onEdit, onSave, onDelete, onCancelEdit,
}: {
  appLanguage: AppLanguage
  tools: ToolInfo[]
  editingTool: CustomTool | null
  onEdit: (tool: CustomTool | null) => void
  onSave: (tool: CustomTool) => void
  onDelete: (id: string) => void
  onCancelEdit: () => void
}) {
  const builtins = tools.filter((t) => t.builtin)
  const custom = tools.filter((t) => !t.builtin)
  const L = appLanguage === 'ru'

  const newTool = (): CustomTool => ({
    id: `ct-${Date.now()}-${Math.random().toString(36).slice(2, 5)}`,
    name: '',
    description: '',
    command: '',
    parameters: [],
    enabled: true,
  })

  return (
    <div className="space-y-6">
      <SettingsSection
        title={L ? 'Встроенные инструменты' : 'Built-in tools'}
        description={L ? 'Это базовые возможности приложения. Они управляются системой и показываются здесь для справки.' : 'Core application capabilities. Managed by the system and shown here for reference.'}
      >
        <div className="space-y-1">
          {builtins.map((t) => (
            <div key={t.name} className="px-3 py-2 rounded-lg bg-zinc-900/50 border border-zinc-800/50">
              <div className="flex items-center gap-2">
                <span className="text-[10px] px-1.5 py-0.5 rounded bg-zinc-800 text-zinc-500 font-mono">{t.name}</span>
              </div>
              <p className="text-xs text-zinc-500 mt-1 line-clamp-2">{t.description}</p>
            </div>
          ))}
        </div>
      </SettingsSection>

      <SettingsSection
        title={L ? 'Пользовательские инструменты' : 'Custom tools'}
        description={L ? 'Собственные команды, которые агент сможет вызывать как отдельные функции.' : 'Custom commands that the agent can call as separate functions.'}
      >
        <div className="flex items-center justify-between mb-2">
          <h3 className="text-sm font-medium text-zinc-300">{L ? 'Пользовательские инструменты' : 'Custom tools'}</h3>
          <button
            onClick={() => onEdit(newTool())}
            className="text-xs px-2.5 py-1 rounded-lg bg-blue-600/20 text-blue-400 hover:bg-blue-600/30 cursor-pointer transition-colors"
          >
            {L ? '+ Добавить' : '+ Add'}
          </button>
        </div>

        {custom.length === 0 && !editingTool && (
          <p className="text-xs text-zinc-600 py-4 text-center">
            {L
              ? 'Нет пользовательских инструментов. Добавьте свой первый инструмент — агент сможет его вызывать.'
              : 'No custom tools yet. Add your first tool — the agent will be able to call it.'}
          </p>
        )}

        {custom.map((t) => (
          <div key={t.id} className="px-3 py-2.5 rounded-lg border border-zinc-800 mb-2">
            <div className="flex items-center justify-between">
              <div className="flex items-center gap-2">
                <span className="text-[10px] px-1.5 py-0.5 rounded bg-emerald-500/15 text-emerald-400 font-mono">{t.name}</span>
                {!t.enabled && <span className="text-[10px] text-zinc-600">{L ? 'отключён' : 'disabled'}</span>}
              </div>
              <div className="flex gap-1">
                <button
                  onClick={() => onEdit({ id: t.id!, name: t.name, description: t.description, command: t.command!, parameters: t.parameters!, enabled: t.enabled })}
                  className="text-[10px] px-2 py-0.5 rounded text-zinc-500 hover:text-zinc-300 hover:bg-zinc-800 cursor-pointer"
                >
                  {L ? 'ред.' : 'edit'}
                </button>
                <button
                  onClick={() => onDelete(t.id!)}
                  className="text-[10px] px-2 py-0.5 rounded text-red-500/60 hover:text-red-400 hover:bg-red-500/10 cursor-pointer"
                >
                  {L ? 'удал.' : 'del'}
                </button>
              </div>
            </div>
            <p className="text-xs text-zinc-500 mt-1">{t.description}</p>
            {t.command && <p className="text-[10px] text-zinc-600 mt-1 font-mono">{t.command}</p>}
          </div>
        ))}

        {editingTool && (
          <ToolEditor appLanguage={appLanguage} tool={editingTool} onSave={onSave} onCancel={onCancelEdit} />
        )}
      </SettingsSection>
    </div>
  )
}

// ---------------------------------------------------------------------------
// Tool editor form
// ---------------------------------------------------------------------------

function ToolEditor({
  appLanguage, tool, onSave, onCancel,
}: {
  appLanguage: AppLanguage
  tool: CustomTool
  onSave: (tool: CustomTool) => void
  onCancel: () => void
}) {
  const [name, setName] = useState(tool.name)
  const [desc, setDesc] = useState(tool.description)
  const [cmd, setCmd] = useState(tool.command)
  const [params, setParams] = useState(tool.parameters)
  const [enabled, setEnabled] = useState(tool.enabled)
  const L = appLanguage === 'ru'

  const addParam = () => {
    setParams([...params, { name: '', description: '', required: false }])
  }

  const updateParam = (idx: number, field: string, value: any) => {
    const updated = [...params]
    ;(updated[idx] as any)[field] = value
    setParams(updated)
  }

  const removeParam = (idx: number) => {
    setParams(params.filter((_, i) => i !== idx))
  }

  const isValid = name.trim() && desc.trim() && cmd.trim() && /^[a-z_][a-z0-9_]*$/.test(name.trim())

  return (
    <div className="border border-blue-500/30 rounded-xl p-4 bg-blue-500/5 space-y-3 mt-3">
      <div>
        <label className="block text-xs text-zinc-400 mb-1">{L ? 'Имя функции (snake_case)' : 'Function name (snake_case)'}</label>
        <input
          value={name}
          onChange={(e) => setName(e.target.value)}
          placeholder="run_tests"
          className="w-full px-3 py-2 bg-zinc-900 border border-zinc-700 rounded-lg text-sm text-zinc-200 focus:border-blue-500 outline-none"
        />
      </div>
      <div>
        <label className="block text-xs text-zinc-400 mb-1">{L ? 'Описание (для агента)' : 'Description (for the agent)'}</label>
        <input
          value={desc}
          onChange={(e) => setDesc(e.target.value)}
          placeholder="Run the project test suite"
          className="w-full px-3 py-2 bg-zinc-900 border border-zinc-700 rounded-lg text-sm text-zinc-200 focus:border-blue-500 outline-none"
        />
      </div>
      <div>
        <label className="block text-xs text-zinc-400 mb-1">
          {L ? 'Команда' : 'Command'} <span className="text-zinc-600">({L ? 'используйте {{param}} для подстановки параметров' : 'use {{param}} for parameter substitution'})</span>
        </label>
        <input
          value={cmd}
          onChange={(e) => setCmd(e.target.value)}
          placeholder="npm test -- {{filter}}"
          className="w-full px-3 py-2 bg-zinc-900 border border-zinc-700 rounded-lg text-sm text-zinc-200 font-mono focus:border-blue-500 outline-none"
        />
      </div>

      <div>
        <div className="flex items-center justify-between mb-2">
          <label className="text-xs text-zinc-400">{L ? 'Параметры' : 'Parameters'}</label>
          <button onClick={addParam} className="text-[10px] text-blue-400 hover:text-blue-300 cursor-pointer">
            {L ? '+ параметр' : '+ param'}
          </button>
        </div>
        {params.map((p, i) => (
          <div key={i} className="flex items-center gap-2 mb-1.5">
            <input
              value={p.name}
              onChange={(e) => updateParam(i, 'name', e.target.value)}
              placeholder={L ? 'имя' : 'name'}
              className="flex-1 px-2 py-1.5 bg-zinc-900 border border-zinc-700 rounded text-xs text-zinc-200 outline-none"
            />
            <input
              value={p.description}
              onChange={(e) => updateParam(i, 'description', e.target.value)}
              placeholder={L ? 'описание' : 'description'}
              className="flex-[2] px-2 py-1.5 bg-zinc-900 border border-zinc-700 rounded text-xs text-zinc-200 outline-none"
            />
            <label className="flex items-center gap-1 text-[10px] text-zinc-500 cursor-pointer">
              <input
                type="checkbox"
                checked={p.required}
                onChange={(e) => updateParam(i, 'required', e.target.checked)}
                className="rounded"
              />
              {L ? 'обяз.' : 'req.'}
            </label>
            <button onClick={() => removeParam(i)} className="text-red-500/60 hover:text-red-400 text-xs cursor-pointer">
              ✕
            </button>
          </div>
        ))}
      </div>

      <label className="flex items-center gap-2 text-xs text-zinc-400 cursor-pointer">
        <input
          type="checkbox"
          checked={enabled}
          onChange={(e) => setEnabled(e.target.checked)}
          className="rounded"
        />
        {L ? 'Включён' : 'Enabled'}
      </label>

      <div className="flex justify-end gap-2 pt-1">
        <button
          onClick={onCancel}
          className="px-3 py-1.5 text-xs text-zinc-400 hover:text-zinc-200 cursor-pointer"
        >
          {L ? 'Отмена' : 'Cancel'}
        </button>
        <button
          onClick={() => onSave({ id: tool.id, name: name.trim(), description: desc.trim(), command: cmd.trim(), parameters: params, enabled })}
          disabled={!isValid}
          className="px-4 py-1.5 text-xs bg-blue-600 text-white rounded-lg hover:bg-blue-500 disabled:opacity-40 disabled:cursor-not-allowed cursor-pointer transition-colors"
        >
          {L ? 'Сохранить' : 'Save'}
        </button>
      </div>
    </div>
  )
}

// ---------------------------------------------------------------------------
// Prompts tab
// ---------------------------------------------------------------------------

const PROMPT_GROUP_LABELS: Record<string, { ru: string; en: string }> = {
  system: { ru: 'Системные промпты агента', en: 'Agent system prompts' },
  intake: { ru: 'Разбор запроса на исследование', en: 'Research intake' },
  screening: { ru: 'Отбор источников (скрининг)', en: 'Source screening' },
  report: { ru: 'Сборка отчёта', en: 'Report composition' },
  critic: { ru: 'Критик / саморефлексия', en: 'Critic / self-reflection' },
  'sub-researcher': { ru: 'Под-исследователь', en: 'Sub-researcher' },
}

function PromptsTab({
  appLanguage, prompts, drafts, onEdit, onResetOne, onOpenDir,
}: {
  appLanguage: AppLanguage
  prompts: PromptListItem[]
  drafts: Record<string, string>
  onEdit: (id: string, v: string) => void
  onResetOne: (id: string) => void
  onOpenDir: () => void
}) {
  const L = appLanguage === 'ru'
  const groups: string[] = []
  for (const p of prompts) if (!groups.includes(p.group)) groups.push(p.group)

  return (
    <div className="space-y-6">
      <div className="rounded-xl border border-zinc-800 bg-zinc-900/40 px-4 py-3 flex items-start gap-3">
        <div className="flex-1 text-[11px] text-zinc-500 leading-relaxed">
          {L
            ? 'Все промпты хранятся в редактируемых файлах. Правки из этого окна (или из файлов в папке промптов) переопределяют встроенные версии и подхватываются автоматически. Токены вида {{name}} подставляются на лету — не удаляйте их.'
            : 'Every prompt lives in an editable file. Edits here (or in the prompts folder) override the built-in versions and are picked up automatically. {{name}} tokens are filled at runtime — keep them.'}
        </div>
        <button
          onClick={onOpenDir}
          className="shrink-0 px-3 py-1.5 text-xs rounded-lg bg-zinc-800 text-zinc-300 hover:bg-zinc-700 cursor-pointer transition-colors"
        >
          {L ? 'Открыть папку промптов' : 'Open prompts folder'}
        </button>
      </div>

      {groups.map((g) => {
        const label = PROMPT_GROUP_LABELS[g]?.[L ? 'ru' : 'en'] ?? g
        return (
          <SettingsSection key={g} title={label} description="">
            <div className="space-y-5">
              {prompts.filter((p) => p.group === g).map((p) => {
                const draft = drafts[p.id] ?? p.text
                const isDefault = draft === p.defaultText
                return (
                  <div key={p.id}>
                    <div className="flex items-center justify-between mb-1 gap-2">
                      <label className="block text-sm font-medium text-zinc-300">
                        {p.title}
                        {!isDefault && (
                          <span className="ml-2 text-[10px] px-1.5 py-0.5 rounded bg-amber-500/15 text-amber-400 align-middle">
                            {L ? 'изменён' : 'overridden'}
                          </span>
                        )}
                      </label>
                      {!isDefault && (
                        <button
                          onClick={() => onResetOne(p.id)}
                          className="text-[10px] px-2 py-0.5 rounded text-zinc-500 hover:text-amber-400 hover:bg-amber-500/10 cursor-pointer transition-colors shrink-0"
                        >
                          {L ? 'Вернуть по умолчанию' : 'Reset to default'}
                        </button>
                      )}
                    </div>
                    <p className="text-[11px] text-zinc-600 mb-1.5">{p.description}</p>
                    {p.placeholders.length > 0 && (
                      <p className="text-[10px] text-zinc-600 mb-2 font-mono">
                        {(L ? 'Токены: ' : 'Tokens: ') + p.placeholders.map((x) => `{{${x}}}`).join('  ')}
                      </p>
                    )}
                    <textarea
                      value={draft}
                      onChange={(e) => onEdit(p.id, e.target.value)}
                      rows={Math.min(20, Math.max(4, draft.split('\n').length + 1))}
                      spellCheck={false}
                      className="w-full px-3 py-2.5 bg-zinc-900 border border-zinc-700 rounded-xl text-xs text-zinc-300 font-mono leading-relaxed focus:border-blue-500 outline-none resize-y min-h-[80px]"
                    />
                  </div>
                )
              })}
            </div>
          </SettingsSection>
        )
      })}
    </div>
  )
}

// ---------------------------------------------------------------------------
// Research tab — advanced research-agent knobs + embed server + index + workflow
// ---------------------------------------------------------------------------

function InferenceSettings({ cfg, appLanguage, onCfgChange }: { cfg: AppConfig; appLanguage: AppLanguage; onCfgChange: (patch: Partial<AppConfig>) => void }) {
  const L = appLanguage === 'ru'
  const [saving, setSaving] = useState(false), [error, setError] = useState('')
  const [draftPath, setDraftPath] = useState(cfg.speculativeDraftModelPath ?? '')
  useEffect(() => { setDraftPath(cfg.speculativeDraftModelPath ?? '') }, [cfg.speculativeDraftModelPath])
  const saveCfg = async (patch: Partial<AppConfig>) => {
    setSaving(true); setError('')
    try { await window.api.saveConfig(patch); onCfgChange(patch) }
    catch (e: any) { setError(e.message ?? String(e)) }
    finally { setSaving(false) }
  }
  return <details className="mt-5 rounded-2xl border border-zinc-800 p-4">
    <summary className="cursor-pointer text-sm text-zinc-300">{L ? 'Дополнительно: ускорение модели' : 'Advanced: inference acceleration'}</summary>
    <p className="my-3 text-xs text-zinc-500">{L ? 'Эти параметры сохраняются сразу. Для тонкой настройки конкретного оборудования.' : 'These parameters save immediately. Tune for your hardware.'}</p>
    {error && <p role="alert" className="mb-3 text-xs text-red-300">{error}</p>}
    <fieldset disabled={saving}>
      <SettingsSection
        title={L ? 'Ускорение локальной модели' : 'Local inference acceleration'}
        description={L ? 'В простое сервер перезапускается автоматически. Если исследование активно, перезапустите сервер после его завершения. Методы ускорения проверяются на совместимость со сборкой. DFlash 2 требует отдельный draft GGUF; скорость зависит от оборудования.' : 'The server restarts automatically when idle; during a run, restart it after completion. Methods require a compatible build. DFlash 2 needs a separate draft GGUF; speed depends on hardware.'}
      >
        <div className="space-y-3">
          <label className="flex items-center justify-between gap-4 text-sm text-zinc-200">
            {L ? 'Глубина рассуждений' : 'Reasoning effort'}
            <select value={cfg.reasoningEffort ?? 'default'} onChange={(e) => saveCfg({ reasoningEffort: e.target.value as AppConfig['reasoningEffort'] })} className="bg-zinc-900 border border-zinc-700 rounded px-2 py-1">
              <option value="default">{L ? 'Как в модели' : 'Model default'}</option>
              <option value="low">{L ? 'Низкая — быстрее' : 'Low — faster'}</option>
              <option value="medium">{L ? 'Средняя' : 'Medium'}</option>
              <option value="xhigh">{L ? 'Максимальная — глубокий анализ' : 'XHigh — deep analysis'}</option>
            </select>
          </label>
          <label className="flex items-center justify-between gap-4 text-sm text-zinc-200">
            CUDA graphs
            <select value={cfg.cudaGraphs ?? 'auto'} onChange={(e) => saveCfg({ cudaGraphs: e.target.value as AppConfig['cudaGraphs'] })} className="bg-zinc-900 border border-zinc-700 rounded px-2 py-1">
              <option value="auto">{L ? 'Авто: выключены на нескольких GPU' : 'Auto: off on multiple GPUs'}</option>
              <option value="on">{L ? 'Включены' : 'On'}</option>
              <option value="off">{L ? 'Выключены' : 'Off'}</option>
            </select>
          </label>
          <label className="flex items-center justify-between gap-4 text-sm text-zinc-200">
            {L ? 'Метод ускорения (экспериментально)' : 'Speculative decoding (experimental)'}
            <select value={cfg.speculativeDecoding ?? 'off'} onChange={(e) => saveCfg({ speculativeDecoding: e.target.value as AppConfig['speculativeDecoding'] })} className="bg-zinc-900 border border-zinc-700 rounded px-2 py-1">
              <option value="off">{L ? 'Выключено' : 'Off'}</option>
              <option value="mtp">MTP · Qwen3.8-27B</option>
              <option value="dflash2">DFlash 2 · Qwen3.8-27B</option>
              <option value="ngram">{L ? 'N-gram · без draft-модели' : 'N-gram · no draft model'}</option>
            </select>
          </label>
          <label className="flex items-center justify-between gap-4 text-sm text-zinc-200">
            {L ? 'Рабочий буфер: меньше — экономнее VRAM' : 'Working batch: smaller saves VRAM'}
            <select value={cfg.inferenceUbatch ?? 'auto'} onChange={(e) => saveCfg({ inferenceUbatch: e.target.value === 'auto' ? null : Number(e.target.value) })} className="bg-zinc-900 border border-zinc-700 rounded px-2 py-1">
              <option value="auto">{L ? 'Авто' : 'Auto'}</option>
              {[128, 256, 512, 1024].map((n) => <option key={n} value={n}>{n}</option>)}
            </select>
          </label>
          {(cfg.speculativeDecoding === 'mtp' || cfg.speculativeDecoding === 'dflash2') && <>
            <label className="flex items-center justify-between gap-4 text-sm text-zinc-200">
              {L ? 'Отдельный рабочий буфер draft' : 'Separate draft working batch'}
              <select value={cfg.speculativeDraftUbatch ?? 'auto'} onChange={(e) => saveCfg({ speculativeDraftUbatch: e.target.value === 'auto' ? null : Number(e.target.value) })} className="bg-zinc-900 border border-zinc-700 rounded px-2 py-1">
                <option value="auto">{L ? 'Как у основной модели' : 'Same as target'}</option>
                {[128, 256, 512].map((n) => <option key={n} value={n}>{n}</option>)}
              </select>
            </label>
            <label className="flex items-center justify-between gap-4 text-sm text-zinc-200">
              {L ? 'Кэш draft-модели' : 'Draft model cache'}
              <select value={cfg.speculativeDraftCache ?? 'f16'} onChange={(e) => saveCfg({ speculativeDraftCache: e.target.value as AppConfig['speculativeDraftCache'] })} className="bg-zinc-900 border border-zinc-700 rounded px-2 py-1">
                <option value="f16">F16</option>
                <option value="q8_0">{L ? 'Q8 — меньше VRAM, проверить скорость' : 'Q8 — saves VRAM; benchmark speed'}</option>
              </select>
            </label>
          </>}
          {cfg.speculativeDecoding === 'mtp' && <label className="flex items-center justify-between gap-4 text-sm text-zinc-200">
            {L ? 'Токенов за MTP-шаг' : 'MTP draft tokens'}
            <select value={cfg.speculativeDraftTokens ?? 2} onChange={(e) => saveCfg({ speculativeDraftTokens: Number(e.target.value) })} className="bg-zinc-900 border border-zinc-700 rounded px-2 py-1">
              {[1, 2, 3, 4, 5, 6].map((n) => <option key={n} value={n}>{n}</option>)}
            </select>
          </label>}
          <div>
            <label htmlFor="dflash-draft-path" className="text-sm text-zinc-200">{L ? 'DFlash 2: путь к draft GGUF (сохраните перед включением)' : 'DFlash 2: draft GGUF path (save before enabling)'}</label>
            <div className="flex gap-2 mt-1">
              <input id="dflash-draft-path" value={draftPath} onChange={(e) => setDraftPath(e.target.value)} placeholder="/path/to/Qwen3.8-27B-DFlash2-Q4_K_M.gguf" className="min-w-0 flex-1 px-2 py-1 bg-zinc-900 border border-zinc-700 rounded text-sm text-zinc-200" />
              <button disabled={saving} onClick={() => saveCfg({ speculativeDraftModelPath: draftPath.trim() || null })} className="px-3 py-1 bg-zinc-800 rounded text-sm text-zinc-200">{L ? 'Сохранить путь' : 'Save path'}</button>
            </div>
          </div>
          {cfg.speculativeDecoding === 'dflash2' && <label className="flex items-center justify-between gap-4 text-sm text-zinc-200">
            {L ? 'Токенов за DFlash-шаг' : 'DFlash draft tokens'}
            <select value={cfg.dflashDraftTokens ?? 7} onChange={(e) => saveCfg({ dflashDraftTokens: Number(e.target.value) })} className="bg-zinc-900 border border-zinc-700 rounded px-2 py-1">
              {[1, 2, 3, 4, 5, 6, 7].map((n) => <option key={n} value={n}>{n}</option>)}
            </select>
          </label>}
          <p className="text-[11px] text-zinc-500">{L ? 'MTP: начните с 2 токенов; DFlash 2: с 7. Резервируется память под проверку и draft-веса, поэтому контекст может уменьшиться. N-gram полезен при повторениях. Сравнивайте с выключенным ускорением на одинаковых задачах.' : 'Start with MTP 2 or DFlash 2 7 tokens. Verification buffers and draft weights reserve memory and may reduce context. N-gram helps repetitive text. Compare against speculation off on identical tasks.'}</p>
        </div>
      </SettingsSection>

    </fieldset>
  </details>
}

function ResearchTab({
  appLanguage, cfg, onCfgChange, workspace,
}: {
  appLanguage: AppLanguage
  cfg: AppConfig
  workspace: string
  onCfgChange: (patch: Partial<AppConfig>) => void
}) {
  const L = appLanguage === 'ru'
  const [saving, setSaving] = useState(false)
  const [saveError, setSaveError] = useState<string | null>(null)
  const [embedState, setEmbedState] = useState<{ isRunning: boolean; modelDownloaded: boolean; modelPath: string | null; defaultModelPath: string; apiUrl: string } | null>(null)
  const [embedBusy, setEmbedBusy] = useState<'download' | 'start' | 'stop' | null>(null)
  const [embedPct, setEmbedPct] = useState<number | null>(null)
  const [embedError, setEmbedError] = useState<string | null>(null)
  const [indexStats, setIndexStats] = useState<{ chunks: number; docs: number; hasVectors: boolean } | null>(null)
  const [indexBusy, setIndexBusy] = useState(false)
  const [indexProgress, setIndexProgress] = useState<{ done: number; total: number } | null>(null)
  const [workspaceForIndex, setWorkspaceForIndex] = useState<string>('')

  const refreshEmbed = async () => {
    try { setEmbedState(await window.api.embedStatus()) } catch {}
  }
  const refreshIndex = async (ws: string) => {
    if (!ws) { setIndexStats(null); return }
    try { setIndexStats(await window.api.knowledgeIndexStats(ws)) } catch {}
  }

  useEffect(() => {
    refreshEmbed()
    const offDl = window.api.onEmbedDownloadProgress((pct) => setEmbedPct(pct))
    const offIdx = window.api.onKnowledgeIndexProgress((p) => setIndexProgress(p))
    setWorkspaceForIndex(workspace)
    setIndexStats(null)
    void refreshIndex(workspace)
    return () => { offDl(); offIdx() }
  }, [workspace])

  const saveCfg = async (patch: Partial<AppConfig>) => {
    setSaving(true)
    setSaveError(null)
    try {
      await window.api.saveConfig(patch)
      onCfgChange(patch)
    } catch (error: any) {
      setSaveError(String(error?.message ?? error))
    } finally { setSaving(false) }
  }

  return (
    <div className="space-y-6">
      {saveError && <p role="alert" className="text-sm text-red-400">{saveError}</p>}
      {/* Workflow */}
      <SettingsSection
        title={L ? 'Порядок исследования' : 'Research workflow'}
        description={L ? 'Подтверждение плана, проверка источников и периодический пересмотр хода исследования.' : 'Controls self-reflection pauses, automatic source verification, and human-in-the-loop plan approvals.'}
      >
        <div className="space-y-3">
          <label className="flex items-start gap-2.5 cursor-pointer">
            <input
              type="checkbox"
              checked={!!cfg.approvalForPlans}
              onChange={(e) => saveCfg({ approvalForPlans: e.target.checked })}
              className="mt-0.5 accent-blue-500"
            />
            <div>
              <div className="text-sm text-zinc-200">{L ? 'Запрашивать подтверждение плана' : 'Require plan approval'}</div>
              <div className="text-[11px] text-zinc-500">{L ? 'Перед тем как агент запустит план исследования, он покажет его пользователю.' : 'Before the agent starts a research plan, it will show it to you for approval.'}</div>
            </div>
          </label>
          <label className="flex items-start gap-2.5 cursor-pointer">
            <input
              type="checkbox"
              checked={!!cfg.autoVerifyBeforeReport}
              onChange={(e) => saveCfg({ autoVerifyBeforeReport: e.target.checked })}
              className="mt-0.5 accent-blue-500"
            />
            <div>
              <div className="text-sm text-zinc-200">{L ? 'Проверять ссылки перед отчётом' : 'Verify sources before report'}</div>
              <div className="text-[11px] text-zinc-500">{L ? 'Проверяет доступность ссылок перед отчётом и отмечает недоступные источники.' : 'Automatically runs verify_sources before generate_report and flags dead links.'}</div>
            </div>
          </label>
          <div>
            <div className="text-sm text-zinc-200 mb-1">{L ? 'Пересмотр хода работы' : 'Supervisor auto-reflection'}</div>
            <div className="text-[11px] text-zinc-500 mb-2">{L ? 'Как часто агент пересматривает ход работы, в шагах. 0 — выключено; углублённое исследование включает эту проверку отдельно.' : 'Every N iterations the agent pauses and calls reflect. 0 = off (deep-research enables it anyway).'}</div>
            <input
              type="number"
              min={0}
              max={50}
              value={cfg.supervisorAutoReflectEvery ?? 0}
              onChange={(e) => saveCfg({ supervisorAutoReflectEvery: Math.max(0, Math.min(50, Number(e.target.value) || 0)) })}
              className="w-28 px-3 py-1.5 bg-zinc-900 border border-zinc-700 rounded-lg text-sm text-zinc-200 focus:border-blue-500 outline-none"
            />
          </div>
        </div>
      </SettingsSection>

      {/* Academic API hints */}
      <SettingsSection
        title={L ? 'Академические API' : 'Academic APIs'}
        description={L ? 'Опциональные контактные email и ключи для вежливого использования API Crossref и Semantic Scholar.' : 'Optional contact emails / API keys for polite use of Crossref and Semantic Scholar.'}
      >
        <div className="space-y-3">
          <div>
            <label className="text-sm text-zinc-200">Crossref <span className="text-zinc-500 text-[11px]">mailto</span></label>
            <input
              type="email"
              placeholder="you@example.com"
              value={cfg.crossrefMailto ?? ''}
              onChange={(e) => saveCfg({ crossrefMailto: e.target.value })}
              className="mt-1 w-full px-3 py-1.5 bg-zinc-900 border border-zinc-700 rounded-lg text-sm text-zinc-200 focus:border-blue-500 outline-none"
            />
            <p className="text-[11px] text-zinc-500 mt-1">{L ? 'Вежливый пул Crossref даёт более стабильные ответы.' : 'Crossref polite pool gives more stable responses.'}</p>
          </div>
          <div>
            <label className="text-sm text-zinc-200">Semantic Scholar <span className="text-zinc-500 text-[11px]">API key</span></label>
            <input
              type="password"
              placeholder={L ? '(не обязательно)' : '(optional)'}
              value={cfg.semanticScholarApiKey ?? ''}
              onChange={(e) => saveCfg({ semanticScholarApiKey: e.target.value })}
              className="mt-1 w-full px-3 py-1.5 bg-zinc-900 border border-zinc-700 rounded-lg text-sm text-zinc-200 focus:border-blue-500 outline-none"
            />
            <p className="text-[11px] text-zinc-500 mt-1">{L ? 'Без ключа действуют ограничения публичного доступа.' : 'Without a key, the public rate limit applies.'}</p>
          </div>
        </div>
      </SettingsSection>

      <details className="rounded-2xl border border-zinc-800 bg-zinc-900/20 p-4">
        <summary className="cursor-pointer text-sm text-zinc-300">{L ? 'Дополнительно: бюджет исследования' : 'Advanced: research budget'}</summary>
        <p className="mt-2 text-xs text-zinc-500">{L ? 'Лимиты отбора источников и контекста исследования. Начните со значений по умолчанию.' : 'Source screening and research context limits. Start with the defaults.'}</p>
        <div className="mt-4 space-y-4">
      {/* Semantic screening budget */}
      <SettingsSection
        title={L ? 'Бюджет ИИ-отбора источников' : 'AI source-screening budget'}
        description={L
          ? 'Сколько времени давать локальной модели на языко-независимую оценку релевантности источников при сборке корпуса. Больше — точнее отбор (особенно для разноязычных источников), но дольше ран; меньше — быстрее, но часть источников отбирается лексической эвристикой.'
          : 'How long the local model may spend judging source relevance (language-agnostic) during corpus build. Higher = more accurate selection (esp. cross-language) but slower runs; lower = faster but more sources fall back to the lexical heuristic.'}
      >
        <div className="flex items-center justify-between gap-4">
          <div className="flex items-center gap-2">
            <input
              type="number"
              min={30}
              max={1200}
              step={30}
              value={cfg.semanticScreeningBudgetSec ?? 240}
              onChange={(e) => saveCfg({ semanticScreeningBudgetSec: Math.max(30, Math.min(1200, Number(e.target.value) || 240)) })}
              className="w-28 px-3 py-1.5 bg-zinc-900 border border-zinc-700 rounded-lg text-sm text-zinc-200 focus:border-blue-500 outline-none"
            />
            <span className="text-sm text-zinc-400">{L ? 'секунд на прогон' : 'seconds per pass'}</span>
          </div>
          <span className="text-[11px] text-zinc-500">{L ? 'по умолчанию 240' : 'default 240'}</span>
        </div>
      </SettingsSection>

      {/* Research working-set tail size */}
      <SettingsSection
        title={L ? 'Размер рабочего набора ресёча' : 'Research working-set size'}
        description={L
          ? 'Сколько токенов текущего состояния ресёча (корпус, план, покрытие) добавлять к каждому запросу к модели. Этот блок собирается заново с диска каждый ход и не кэшируется, поэтому пересчитывается целиком при каждом ходе — это главный источник задержки на больших контекстах. Меньше — заметно быстрее ходы (модель добирает детали через list_selected_corpus / list_evidence); больше — модель видит больше контекста за ход, но медленнее.'
          : 'How many tokens of the current research state (corpus, plan, coverage) to append to every model call. This block is rebuilt from disk each turn and is never cached, so it is fully re-prefilled every turn — the main source of latency on large contexts. Lower = noticeably faster turns (the model pulls detail via list_selected_corpus / list_evidence); higher = more context per turn but slower.'}
      >
        <div className="flex items-center justify-between gap-4">
          <div className="flex items-center gap-2">
            <input
              type="number"
              min={2000}
              max={64000}
              step={1000}
              value={cfg.researchTailMaxTokens ?? 12000}
              onChange={(e) => saveCfg({ researchTailMaxTokens: Math.max(2000, Math.min(64000, Number(e.target.value) || 12000)) })}
              className="w-28 px-3 py-1.5 bg-zinc-900 border border-zinc-700 rounded-lg text-sm text-zinc-200 focus:border-blue-500 outline-none"
            />
            <span className="text-sm text-zinc-400">{L ? 'токенов на ход' : 'tokens per turn'}</span>
          </div>
          <span className="text-[11px] text-zinc-500">{L ? 'по умолчанию 12000' : 'default 12000'}</span>
        </div>
      </SettingsSection>

        </div>
      </details>

      {/* Embed server */}
      <SettingsSection
        title={L ? 'Сервер эмбеддингов' : 'Embedding server'}
        description={L ? 'Локальный llama-server с моделью bge-m3 для векторного поиска по собранным исследованиям.' : 'Local llama-server running bge-m3 for vector search over collected research.'}
      >
        <div className="space-y-3">
          <label className="flex items-start gap-2.5 cursor-pointer">
            <input
              type="checkbox"
              checked={!!cfg.embedEnabled}
              onChange={(e) => saveCfg({ embedEnabled: e.target.checked })}
              className="mt-0.5 accent-blue-500"
            />
            <div>
              <div className="text-sm text-zinc-200">{L ? 'Использовать векторные эмбеддинги' : 'Use vector embeddings'}</div>
              <div className="text-[11px] text-zinc-500">{L ? 'Включает семантический поиск поверх локального BM25 индекса (~540 МБ модель).' : 'Enables semantic search on top of the local BM25 index (~540 MB model).'}</div>
            </div>
          </label>
          <div className="rounded-lg border border-zinc-800 bg-zinc-900/40 p-3 text-[11px] space-y-2">
            <div className="flex items-center gap-2">
              <span className="text-zinc-500">{L ? 'Статус:' : 'Status:'}</span>
              <span className={embedState?.isRunning ? 'text-emerald-400' : 'text-zinc-400'}>
                {embedState?.isRunning ? (L ? 'запущен' : 'running') : (L ? 'остановлен' : 'stopped')}
              </span>
              {embedState?.modelDownloaded ? (
                <span className="ml-2 text-emerald-400">{L ? '✓ модель скачана' : '✓ model downloaded'}</span>
              ) : (
                <span className="ml-2 text-amber-400">{L ? 'модель не скачана' : 'model not downloaded'}</span>
              )}
            </div>
            {embedState?.modelPath && (
              <div className="text-zinc-600 font-mono truncate">{embedState.modelPath}</div>
            )}
            {embedPct !== null && embedBusy === 'download' && (
              <div className="text-zinc-500">{L ? 'Загрузка:' : 'Downloading:'} {embedPct}%</div>
            )}
            {embedError && <div className="text-red-400">{embedError}</div>}
          </div>
          <div className="flex flex-wrap gap-2">
            <button
              type="button"
              disabled={!!embedBusy || embedState?.modelDownloaded}
              onClick={async () => {
                setEmbedBusy('download'); setEmbedError(null); setEmbedPct(0)
                const r = await window.api.embedDownloadModel()
                setEmbedBusy(null); setEmbedPct(null)
                if (!r.ok) setEmbedError(r.error || 'download failed')
                refreshEmbed()
              }}
              className="px-3 py-1.5 text-xs rounded-lg bg-blue-600/90 text-white hover:bg-blue-500 cursor-pointer disabled:opacity-40 disabled:cursor-not-allowed"
            >
              {L ? 'Скачать bge-m3 (~540МБ)' : 'Download bge-m3 (~540MB)'}
            </button>
            <button
              type="button"
              disabled={!!embedBusy || !embedState?.modelDownloaded || embedState?.isRunning}
              onClick={async () => {
                setEmbedBusy('start'); setEmbedError(null)
                const r = await window.api.embedStart()
                setEmbedBusy(null)
                if (!r.ok) setEmbedError(r.error || 'start failed')
                refreshEmbed()
              }}
              className="px-3 py-1.5 text-xs rounded-lg bg-emerald-600/90 text-white hover:bg-emerald-500 cursor-pointer disabled:opacity-40 disabled:cursor-not-allowed"
            >
              {L ? 'Запустить' : 'Start'}
            </button>
            <button
              type="button"
              disabled={!!embedBusy || !embedState?.isRunning}
              onClick={async () => {
                setEmbedBusy('stop'); setEmbedError(null)
                await window.api.embedStop()
                setEmbedBusy(null); refreshEmbed()
              }}
              className="px-3 py-1.5 text-xs rounded-lg bg-zinc-700 text-zinc-100 hover:bg-zinc-600 cursor-pointer disabled:opacity-40 disabled:cursor-not-allowed"
            >
              {L ? 'Остановить' : 'Stop'}
            </button>
          </div>
        </div>
      </SettingsSection>

      {/* Knowledge index */}
      <SettingsSection
        title={L ? 'Индекс знаний' : 'Knowledge index'}
        description={L ? 'Поиск по материалам исследований и сохранённым находкам текущего проекта: по словам и по смыслу.' : 'Hybrid BM25 + vector index over .research/ and saved findings for the current workspace.'}
      >
        <div className="space-y-3">
          <div className="rounded-lg border border-zinc-800 bg-zinc-900/40 p-3 text-[11px]">
            <div className="flex items-center gap-3 flex-wrap">
              <span className="text-zinc-500">{L ? 'Проект:' : 'Workspace:'}</span>
              <span className="text-zinc-300 font-mono truncate max-w-[260px]" title={workspaceForIndex || '(none)'}>
                {workspaceForIndex || (L ? '(не выбран)' : '(none)')}
              </span>
            </div>
            {indexStats ? (
              <div className="mt-2 text-zinc-400">
                {L ? 'Фрагментов:' : 'Chunks:'} <span className="font-mono text-zinc-200">{indexStats.chunks}</span>
                <span className="mx-2">·</span>
                {L ? 'документов:' : 'documents:'} <span className="font-mono text-zinc-200">{indexStats.docs}</span>
                <span className="mx-2">·</span>
                {L ? 'векторы:' : 'vectors:'}{' '}
                <span className={indexStats.hasVectors ? 'text-emerald-400' : 'text-zinc-500'}>
                  {indexStats.hasVectors ? (L ? 'есть' : 'present') : (L ? 'нет' : 'none')}
                </span>
              </div>
            ) : (
              <div className="mt-2 text-zinc-500">{L ? 'Статистика недоступна.' : 'Stats unavailable.'}</div>
            )}
            {indexBusy && indexProgress && (
              <div className="mt-2 text-zinc-500">
                {L ? 'Индексация:' : 'Indexing:'} {indexProgress.done} / {indexProgress.total}
              </div>
            )}
          </div>
          <button
            type="button"
            disabled={indexBusy || !workspaceForIndex}
            onClick={async () => {
              if (!workspaceForIndex) return
              setIndexBusy(true); setIndexProgress(null)
              const r = await window.api.knowledgeIndexRebuild(workspaceForIndex)
              setIndexBusy(false)
              if (!r.ok) alert(r.error || 'rebuild failed')
              refreshIndex(workspaceForIndex)
            }}
            className="px-3 py-1.5 text-xs rounded-lg bg-blue-600/90 text-white hover:bg-blue-500 cursor-pointer disabled:opacity-40 disabled:cursor-not-allowed"
          >
            {L ? 'Перестроить индекс' : 'Rebuild index'}
          </button>
        </div>
      </SettingsSection>

      {saving && (
        <div className="text-[11px] text-zinc-500">{L ? 'Сохранение…' : 'Saving…'}</div>
      )}
    </div>
  )
}
