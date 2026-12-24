import {effectiveVramSaving, DEFAULT_QUANT, initialGpuIndex, resolveModelLaunchSelection, resolveModelSelection, automaticContext, AUTOMATIC_CONTEXT_TARGET, type SelectionMode} from '../../model-selection'
import {ModelSelectionControls, Qwen4MemoryControl} from './ModelSelectionControls'
import { useState, useEffect, useRef } from "react";
import type {
  AppStatus,
  DownloadProgress,
  GpuMode,
  ModelFamily,
  ModelVariantInfo,
  SystemResources,
} from "../../electron/types";
import type { AppConfig, WebSearchProvider } from "../../electron/config";
import { SetupBackendUpdate, setupErrorText } from "./SetupBackendUpdate";
import "./setup.css";
import { AppBrand } from "./AppBrand";
import { gpuMemoryRecoveryText } from '../../gpu-launch-errors';
import {
  isKnownUnsupportedQwen4Backend,
  QWEN4_MIN_BACKEND_BUILD,
} from "../../backend-compatibility";

interface Props {
  status: AppStatus | null;
  downloadProgress: DownloadProgress | null;
  buildStatus: string | null;
  onComplete: () => void;
  appLanguage?: "ru" | "en";
  onLanguageChange?: (lang: "ru" | "en") => void;
}

type Phase =
  | "idle"
  | "installing"
  | "search"
  | "downloading"
  | "starting"
  | "done"
  | "error";



const CTX_OPTIONS = [
  { value: 1048576, label: "1M" },
  { value: 524288, label: "512K" },
  { value: 262144, label: "262K" },
  { value: 131072, label: "131K" },
  { value: 65536, label: "65K" },
  { value: 32768, label: "32K" },
  { value: 24576, label: "24K" },
  { value: 16384, label: "16K" },
  { value: 12288, label: "12K" },
  { value: 8192, label: "8K" },
  { value: 6144, label: "6K" },
  { value: 4096, label: "4K" },
];

function formatSize(mb: number, lang: "ru" | "en" = "ru"): string {
  return (mb / 1024).toFixed(1) + (lang === "ru" ? " ГБ" : " GB");
}

function formatCtx(tokens: number): string {
  if (tokens >= 1048576) return `${tokens / 1048576}M`;
  if (tokens >= 1024) return Math.round(tokens / 1024) + "K";
  return String(tokens);
}

function variantsForFamily(
  variants: ModelVariantInfo[],
  familyId: string,
): ModelVariantInfo[] {
  return variants.filter((v) => v.family === familyId);
}

function pickQuantForFamily(
  variants: ModelVariantInfo[],
  family: ModelFamily,
  preferredQuant: string,
): string {
  const pool = variantsForFamily(variants, family.id);
  if (pool.length === 0) return preferredQuant;
  const preferred = pool.find((v) => v.quant === preferredQuant && v.fits);
  if (preferred) return preferred.quant;
  const defaultFit = pool.find(
    (v) => v.quant === family.defaultQuant && (v.fits || family.defaultQuant === DEFAULT_QUANT),
  );
  if (defaultFit) return defaultFit.quant;
  return (
    pool.find((v) => v.recommended)?.quant ??
    pool.find((v) => v.fits)?.quant ??
    family.defaultQuant
  );
}

function displayQuant(quant: string): string {
  return quant
    .replace(/^9B-/, "")
    .replace(/^4-/, "")
    .replace(/^27-/, "")
    .replace(/^UD-/, "");
}

export function SetupWizard({
  status,
  downloadProgress,
  buildStatus,
  onComplete,
  appLanguage = "ru",
  onLanguageChange,
}: Props) {
  const L = appLanguage === "ru";
  const [phase, setPhase] = useState<Phase>("idle");
  const [error, setError] = useState<string | null>(null);
  const [backendBusy, setBackendBusy] = useState(false);
  const [backendTag, setBackendTag] = useState<string | null>(null);
  const [logs, setLogs] = useState<string[]>([]);
  const [startTime, setStartTime] = useState<number | null>(null);
  const logRef = useRef<HTMLDivElement>(null);

  const [variants, setVariants] = useState<ModelVariantInfo[]>([]);
  const [families, setFamilies] = useState<ModelFamily[]>([]);
  const [selectedFamilyId, setSelectedFamilyId] = useState<string>("");
  const [resources, setResources] = useState<SystemResources | null>(null);
  const [selectedQuant, setSelectedQuant] = useState(DEFAULT_QUANT);
  const [selectedCtx, setSelectedCtx] = useState<number>(AUTOMATIC_CONTEXT_TARGET);
  const [modelMode,setModelMode] = useState<SelectionMode>('auto');
  const [contextMode,setContextMode] = useState<SelectionMode>('auto');
  const [saveVram,setSaveVram] = useState(false);
  const [selectedGpuMode, setSelectedGpuMode] = useState<GpuMode>("single");
  const [selectedGpuIndex, setSelectedGpuIndex] = useState<number>(0);
  const [searchDetail, setSearchDetail] = useState("");
  const [useSearxngSearch, setUseSearxngSearch] = useState(true);
  const [searchState, setSearchState] = useState<"pending" | "ready" | "deferred">("pending");
  const [savedWebSearchProvider, setSavedWebSearchProvider] =
    useState<WebSearchProvider>("disabled");
  const [savedSearxngBaseUrl, setSavedSearxngBaseUrl] = useState<string | null>(
    null,
  );


  useEffect(() => {
    Promise.all([
      window.api.getConfig(),
      window.api.detectResources(),
      window.api.getModelFamilies(),
    ])
      .then(async ([cfg, detected, fams]) => {
        const gpuMode = cfg.gpuMode ?? "single";
        const gpuIndex = initialGpuIndex(detected.gpus,cfg.gpuIndex);
        const v = await window.api.getModelVariants({ gpuMode, gpuIndex });

        setSaveVram(cfg.qwen4SaveVram === true);
        setResources(detected);
        setVariants(v);
        setFamilies(fams);
        setSelectedGpuMode(gpuMode);
        setSelectedGpuIndex(gpuIndex);
        const currentProvider =
          cfg.webSearchProvider ??
          (cfg.searxngBaseUrl ? "custom-searxng" : "disabled");
        setSavedWebSearchProvider(currentProvider);
        setSavedSearxngBaseUrl(cfg.searxngBaseUrl ?? null);
        setUseSearxngSearch(currentProvider !== "disabled");
        const initial = resolveModelSelection(v,cfg);
        const quant = initial.quant;
        setModelMode(initial.modelMode); setContextMode(initial.contextMode);
        setSelectedQuant(quant);
        const activeVariant = v.find(
          (vi: ModelVariantInfo) => vi.quant === quant,
        );
        const familyId =
          activeVariant?.family ??
          fams.find((f) => f.recommended)?.id ??
          fams[0]?.id ??
          "";
        setSelectedFamilyId(familyId);
        await window.api.selectModelVariant(quant);
        setSelectedCtx(initial.context);

      })
      .catch(error => {
        setError(setupErrorText(error));
        setPhase("error");
      });
  }, []);

  const selected = variants.find((v) => v.quant === selectedQuant);
  const selectedFamily =
    families.find((f) => f.id === selectedFamilyId) ?? null;
  const availableGpus = resources?.gpus ?? [];
  const hasMultipleGpus = availableGpus.length > 1;
  const selectedGpu =
    availableGpus.find((gpu) => gpu.index === selectedGpuIndex) ??
    availableGpus[0] ??
    null;

  const needsDeviceDetection=Boolean(!status?.llamaReady && resources?.hasVulkanGpu && !availableGpus.length);

  const persistSelection = async (patch:Partial<AppConfig>, quant?:string) => {
    try {
      if(quant)await window.api.selectModelVariant(quant);
      await window.api.saveConfig(patch);
    } catch(error) {
      setError(setupErrorText(error));setPhase('error');
    }
  };

  const refreshVariantsForGpu = async (
    gpuMode: GpuMode,
    gpuIndex: number,
    preferredQuant = selectedQuant,
    preferredCtx = selectedCtx,
    preferredFamilyId = selectedFamilyId,
  ) => {
    const nextVariants = await window.api.getModelVariants({
      gpuMode,
      gpuIndex,
    });
    setVariants(nextVariants);
    const resolved = resolveModelSelection(nextVariants,{lastQuant:preferredQuant,ctxSize:preferredCtx,modelSelectionMode:modelMode,contextSelectionMode:contextMode});
    const nextQuant = resolved.quant;
    setSelectedQuant(nextQuant);
    const nextVariant = nextVariants.find(
      (variant) => variant.quant === nextQuant,
    );
    if (nextVariant?.family && nextVariant.family !== preferredFamilyId) {
      setSelectedFamilyId(nextVariant.family);
    }
    const nextCtx = resolved.context;
    setSelectedCtx(nextCtx);
    await persistSelection({
        modelSelectionMode:modelMode, contextSelectionMode:contextMode,
        lastQuant: nextQuant,
        ctxSize: nextCtx,
        gpuMode,
        gpuIndex,
      },nextQuant);
  };

  const handleSelectVariant = async (quant: string) => {
    setModelMode('manual');
    setSelectedQuant(quant);
    const v = variants.find((vi) => vi.quant === quant);
    if (v?.family) setSelectedFamilyId(v.family);
    const newCtx = contextMode === 'auto' ? automaticContext(v) : selectedCtx;
    setSelectedCtx(newCtx);
    await persistSelection({ lastQuant: quant, ctxSize: newCtx, modelSelectionMode:'manual',contextSelectionMode:contextMode },quant);
  };

  const handleSelectFamily = async (familyId: string) => {
    setModelMode('manual');
    const family = families.find((f) => f.id === familyId);
    if (!family) return;
    setSelectedFamilyId(familyId);
    const nextQuant = pickQuantForFamily(variants, family, selectedQuant);
    setSelectedQuant(nextQuant);
    const nextVariant = variants.find((v) => v.quant === nextQuant);
    const newCtx = contextMode === 'auto' ? automaticContext(nextVariant) : selectedCtx;
    setSelectedCtx(newCtx);
    await persistSelection({ lastQuant: nextQuant, ctxSize: newCtx, modelSelectionMode:'manual',contextSelectionMode:contextMode },nextQuant);
  };

  const handleSelectCtx = async (value: number) => {
    setContextMode('manual');
    setSelectedCtx(value);
    await persistSelection({ ctxSize: value, contextSelectionMode:'manual' });
  };

  const selection = resolveModelSelection(variants,{lastQuant:selectedQuant,ctxSize:selectedCtx,modelSelectionMode:'manual',contextSelectionMode:'manual'});

  useEffect(() => {
    if (phase !== "search") return;
    let previous = "";
    setSearchDetail("");
    return window.api.onWebSearchProgress?.((status) => {
      setSearchDetail(status.detail);
      const stage = status.nativePhase ?? status.detail;
      if (stage !== previous) {
        previous = stage;
        setLogs(logs => [...logs, status.detail]);
      }
    });
  }, [phase]);

  const addLog = (msg: string) => {
    setLogs((prev) => [...prev, `[${new Date().toLocaleTimeString()}] ${msg}`]);
  };

  useEffect(() => {
    if (logRef.current) logRef.current.scrollTop = logRef.current.scrollHeight;
  }, [logs]);

  useEffect(() => {
    if (buildStatus && (phase === "installing" || phase === "starting"))
      addLog(buildStatus);
  }, [buildStatus]);

  useEffect(() => {
    if (downloadProgress && phase === "downloading") {
      if (downloadProgress.totalMb > 0) {
        addLog(`\u{1F4E5} ${downloadProgress.status}`);
      } else if (downloadProgress.status) {
        addLog(downloadProgress.status);
      }
    }
  }, [downloadProgress?.status]);

  function searchProvider(enabled: boolean): WebSearchProvider {
    if (!enabled) return "disabled";
    if (savedWebSearchProvider === "custom-searxng" && savedSearxngBaseUrl) return "custom-searxng";
    return savedWebSearchProvider === "managed-searxng" ? "managed-searxng" : "native-searxng";
  }

  function toggleSearch() {
    const enabled = !useSearxngSearch;
    setUseSearxngSearch(enabled);
    setSearchState("pending");
    void persistSelection({ webSearchProvider: searchProvider(enabled) });
  }

  const handleStart = async () => {
    if (backendBusy) return;
    if (!selection.canAttemptLaunch && !needsDeviceDetection) { setError(L?'Выберите поддерживаемую модель и допустимый для неё контекст.':'Choose a supported model and a valid context size.');setPhase('error');return; }
    if (
      selectedQuant.startsWith("4-") &&
      isKnownUnsupportedQwen4Backend(backendTag)
    ) {
      setError(
        L
          ? `Обновите llama-server кнопкой выше: для Qwen4 нужна версия b${QWEN4_MIN_BACKEND_BUILD} или новее.`
          : `Update llama-server using the button above: Qwen4 requires b${QWEN4_MIN_BACKEND_BUILD} or newer.`,
      );
      setPhase("error");
      return;
    }
    setPhase("installing");
    setSearchState("pending");
    setError(null);
    setLogs([]);
    setStartTime(Date.now());

    try {
      const nextWebSearchProvider = searchProvider(useSearxngSearch);

      await window.api.saveConfig({
        modelSelectionMode:modelMode,contextSelectionMode:contextMode,
        lastQuant: selectedQuant,
        ctxSize: selectedCtx,
        gpuMode: selectedGpuMode,
        gpuIndex: selectedGpuIndex,
        webSearchProvider: nextWebSearchProvider,
      });

      if (!status?.llamaReady) {
        addLog(
          L
            ? "\u{1F50D} Определение оптимального бинарника для вашей системы…"
            : "\u{1F50D} Detecting optimal binary for your system…",
        );
        await window.api.ensureLlama();
        addLog(
          L
            ? "\u2705 llama-server установлен!"
            : "\u2705 llama-server installed!",
        );
      } else {
        addLog(
          L
            ? "\u2705 llama-server уже установлен — пропускаем"
            : "\u2705 llama-server already installed — skipping",
        );
      }

      if (useSearxngSearch) {
        setPhase("search");
        if (nextWebSearchProvider === "native-searxng") {
          addLog(L ? "Подготавливаем собственный Python и локальный поиск без Docker…" : "Preparing a private Python runtime and local search without Docker…");
        } else if (nextWebSearchProvider === "managed-searxng") {
          addLog(
            L
              ? "\u{1F50D} Подготавливаем локальный SearXNG через Docker…"
              : "\u{1F50D} Preparing local SearXNG via Docker…",
          );
        } else {
          addLog(
            L
              ? "\u{1F50D} Проверяем доступность внешнего SearXNG…"
              : "\u{1F50D} Checking external SearXNG availability…",
          );
        }
        try {
          const search = await window.api.ensureWebSearch({
            webSearchProvider: nextWebSearchProvider,
            searxngBaseUrl: savedSearxngBaseUrl,
          });
          if (!search.healthy) throw new Error(search.detail || "SearXNG");
          setSearchState("ready");
          addLog((L ? "Поиск готов. " : "Web search ready. ") + (search.effectiveBaseUrl ?? search.detail));
        } catch (error) {
          // Native search is also prepared on demand by the search tools.
          if (nextWebSearchProvider !== "native-searxng") throw error;
          setSearchState("deferred");
          addLog((L ? "Поиск пока недоступен. " : "Search is unavailable. ") + setupErrorText(error));
        }
      }

      const freshVariants=await window.api.getModelVariants({gpuMode:selectedGpuMode,gpuIndex:selectedGpuIndex});
      setResources(await window.api.detectResources());
      const resolveStart = needsDeviceDetection ? resolveModelSelection : resolveModelLaunchSelection;
      const verified=resolveStart(freshVariants,{lastQuant:selectedQuant,ctxSize:selectedCtx,modelSelectionMode:modelMode,contextSelectionMode:contextMode});
      if(!verified.canAttemptLaunch)throw new Error(L?'Выберите поддерживаемую модель и допустимый для неё контекст.':'Choose a supported model and a valid context size.');
      setVariants(freshVariants);setSelectedQuant(verified.quant);setSelectedCtx(verified.context);
      if(verified.variant)setSelectedFamilyId(verified.variant.family);
      await window.api.selectModelVariant(verified.quant);
      const useSaving = effectiveVramSaving(verified.variant,saveVram)
      if (saveVram && !useSaving && !verified.variant?.compactCuda) {
        addLog(L ? 'Экономия видеопамяти недоступна на этом движке. Используем автоматическое размещение без лимита.' : 'VRAM saving is unavailable on this engine. Using automatic placement without a cap.')
      }
      setSaveVram(useSaving)
      await window.api.saveConfig({lastQuant:verified.quant,qwen4SaveVram:useSaving,ctxSize:verified.context,modelSelectionMode:modelMode,contextSelectionMode:contextMode});
      const verifiedFamily=families.find(f=>f.id===verified.variant?.family);
      addLog(L?`Выбрано: ${verifiedFamily?.label??verified.quant}, контекст ${formatCtx(verified.context)}.`:`Selected: ${verifiedFamily?.label??verified.quant}, context ${formatCtx(verified.context)}.`);

      setPhase("downloading");
      // Re-query status for the CURRENTLY selected variant (user may have
      // switched model family after the initial status was computed).
      const freshStatus = await window.api.getStatus();
      if (!freshStatus?.modelDownloaded) {
        addLog(
          L
            ? `\u{1F4E5} Начинаем скачивание модели (${verifiedFamily?.label ?? ""} · ${displayQuant(verified.quant)})…`
            : `\u{1F4E5} Starting model download (${verifiedFamily?.label ?? ""} · ${displayQuant(verified.quant)})…`,
        );
        const modelPath = await window.api.downloadModel();
        addLog(
          L
            ? `\u2705 Модель скачана: ${modelPath.split(/[\\/]/).pop()}`
            : `\u2705 Model downloaded: ${modelPath.split(/[\\/]/).pop()}`,
        );
      } else {
        addLog(
          L
            ? "\u2705 Модель уже скачана — пропускаем"
            : "\u2705 Model already downloaded — skipping",
        );
      }

      setPhase("starting");
      addLog(
        L
          ? "\u{1F680} Запускаем llama-server…"
          : "\u{1F680} Starting llama-server…",
      );
      await window.api.startServer();
      addLog(
        L
          ? "\u2705 Сервер запущен и готов к работе!"
          : "\u2705 Server started and ready!",
      );

      setPhase("done");
    } catch (e: any) {
      const raw = setupErrorText(e);
      const msg = gpuMemoryRecoveryText(raw, appLanguage);
      setError(msg);
      addLog(L ? `\u274C Ошибка: ${msg}` : `\u274C Error: ${msg}`);
      setPhase("error");
    }
  };


  const elapsed = startTime ? Math.round((Date.now() - startTime) / 1000) : 0;
  const elapsedStr =
    elapsed > 0
      ? `${Math.floor(elapsed / 60)}:${String(elapsed % 60).padStart(2, "0")}`
      : "";

  const selectedSize = selected
    ? formatSize(selected.sizeMb, appLanguage)
    : L
      ? "~20 ГБ"
      : "~20 GB";
  const maxCtx = selected?.maxCtx ?? 262144;
  const selectableMaxCtx = selected?.selectableMaxCtx ?? maxCtx;
  const availableCtxOptions = CTX_OPTIONS.filter(
    (o) => o.value <= selectableMaxCtx,
  );
  const isRunning =
    backendBusy || (phase !== "idle" && phase !== "done" && phase !== "error");
  const backendRequired =
    selectedQuant.startsWith("4-") &&
    isKnownUnsupportedQwen4Backend(backendTag);
  const modelDescriptions: Record<string, string> = {
    "qwen4-35b-a3b": L ? "35B · 3B активных · MoE" : "35B · 3B active · MoE",
    "qwen3.8-27b": L ? "27B · плотная модель" : "27B · dense model",
  };
  const orderedFamilies = families.filter(f=>!selected?.compactCuda || f.id===selected.family).sort(
    (a, b) =>
      ["qwen4-35b-a3b", "qwen3.8-27b"].indexOf(a.id) -
      ["qwen4-35b-a3b", "qwen3.8-27b"].indexOf(b.id),
  );
  const currentStep =
    phase === "downloading"
      ? 0
      : phase === "search"
        ? 1
        : phase === "starting"
          ? 2
          : -1;
  function searchStatusLabel() {
    if (!useSearxngSearch) return L ? "Выключен" : "Off";
    if (phase === "search" && searchDetail) return searchDetail;
    if (searchState === "deferred") return L ? "Повторим при первом поиске" : "Will retry on first search";
    if (searchState === "ready") return L ? "SearXNG · готов" : "SearXNG · ready";
    return L ? "SearXNG · проверим при запуске" : "SearXNG · checked on launch";
  }

  const readiness = [
    {
      title: L ? "Файлы модели" : "Model files",
      detail: status?.modelDownloaded
        ? L
          ? "Уже на компьютере"
          : "Already on this computer"
        : selectedSize,
      ready:
        Boolean(status?.modelDownloaded) ||
        phase === "starting" ||
        phase === "done",
      icon: "download",
    },
    {
      title: L ? "Поиск в интернете" : "Web search",
      detail: searchStatusLabel(),
      ready: useSearxngSearch && searchState === "ready",
      icon: "globe",
    },
    {
      title: L ? "Локальный сервер" : "Local server",
      detail:
        phase === "done"
          ? L
            ? "Готов к работе"
            : "Ready"
          : L
            ? "Запустится последним"
            : "Starts when everything is ready",
      ready: phase === "done",
      icon: "arrow",
    },
  ];
  const activeStage: Partial<Record<Phase, string>> = {
    installing: L ? "Устанавливаем движок" : "Installing the engine",
    downloading: L ? "Скачиваем модель" : "Downloading the model",
    search: L ? "Подготавливаем поиск" : "Preparing web search",
    starting: L ? "Загружаем модель в память" : "Loading model into memory",
  };
  const stageLabel = backendBusy
    ? L
      ? "Обновляем движок"
      : "Updating engine"
    : phase === "error"
      ? L
        ? "Нужен ещё один шаг"
        : "One more step"
      : phase === "done"
        ? L
          ? "Всё готово к работе"
          : "Ready to go"
        : isRunning
          ? activeStage[phase]
          : L
            ? "Перед запуском"
            : "Launch checklist";

  return (
    <div className="setup-shell">
      <div className="setup-page">
        <header className="setup-topbar">
          <AppBrand
            className="setup-brand"
            iconSize={38}
            caption={L ? "Локальное рабочее пространство" : "Your local workspace"}
          />
          <div
            className="setup-language"
            aria-label={L ? "Язык интерфейса" : "Interface language"}
          >
            {(["ru", "en"] as const).map((lang) => (
              <button
                key={lang}
                aria-pressed={appLanguage === lang}
                onClick={() => onLanguageChange?.(lang)}
              >
                {lang.toUpperCase()}
              </button>
            ))}
          </div>
        </header>
        <div className="setup-intro">
          <span className="setup-eyebrow">
            {L ? "ПЕРВЫЙ ЗАПУСК" : "GETTING STARTED"}
          </span>
          <h1>{L ? "Начнём с вашей модели." : "Start with your model."}</h1>
          <p>
            {L
              ? "Подготовьте модель и инструменты. Дальше — задачи, исследования и результаты."
              : "Set up your model and tools. Then get to tasks, research, and results."}
          </p>
        </div>
        <div className="setup-layout">
          <div className="setup-main">
            <fieldset
              disabled={isRunning || phase === "done"}
              className="setup-options"
            >
              <section className="setup-panel">
                <div className="setup-section-title">
                  <span className="setup-section-number">01</span>
                  <div>
                    <h2>{L ? "Модель" : "Model"}</h2>
                    <p>
                      {L
                        ? "Выберите основу для своего агента"
                        : "Choose the foundation for your agent"}
                    </p>
                  </div>
                  <SetupIcon name="chip" />
                </div>
                <ModelSelectionControls unavailableModel={variants.length>0&&!variants.some(v=>v.quant===selectedQuant)} invalidContext={Boolean(selected)&&!selection.canAttemptLaunch&&!needsDeviceDetection} unknownMemory={resources?.gpus.some(g=>g.memoryType==='unknown')} language={appLanguage} problem={variants.length>0&&!selection.canLaunch&&!needsDeviceDetection}/>
                <div
                  className="setup-models"
                  role="group"
                  aria-label={L ? "Семейство модели" : "Model family"}
                >
                  {orderedFamilies.map((f) => (
                    <button
                      type="button"
                      className={`setup-model ${f.id === selectedFamilyId ? "is-selected" : ""}`}
                      key={f.id}
                      aria-pressed={f.id === selectedFamilyId}
                      onClick={() => handleSelectFamily(f.id)}
                    >
                      <div className="setup-model-top">
                        <span className="setup-model-glyph">
                          <SetupIcon
                            name="chip"
                          />
                        </span>
                        <span className="setup-radio">
                          {f.id === selectedFamilyId && (
                            <SetupIcon name="check" />
                          )}
                        </span>
                      </div>
                      <strong>{f.label}</strong>
                      <span>{modelDescriptions[f.id] ?? f.label}</span>
                      <small>
                        {variantsForFamily(variants, f.id).some((v) => v.fits)
                          ? variantsForFamily(variants,f.id).some(v=>v.recommended)
                            ? L
                              ? "Рекомендуем"
                              : "Recommended"
                            : L
                              ? "Подходит"
                              : "Available"
                          : variantsForFamily(variants, f.id).some(v => v.diskContext)
                            ? L ? "Подгрузка с диска · нужен SSD" : "Disk paging · SSD required"
                          : L
                            ? "Требует больше памяти"
                            : "Needs more memory"}
                      </small>
                    </button>
                  ))}
                  {!families.length && (
                    <p className="setup-muted" role="status">
                      {L
                        ? "Определяем доступные модели…"
                        : "Finding available models…"}
                    </p>
                  )}
                </div>
                <div className="setup-form-row">
                  <label className="setup-field">
                    <span>{L ? "Квантование" : "Quantization"}</span>
                    <div className="setup-select-wrap">
                      <select
                        value={selectedQuant}
                        onChange={(e) => handleSelectVariant(e.target.value)}
                      >
                        {variantsForFamily(variants, selectedFamilyId).map(
                          (v) => (
                            <option
                              key={v.quant}
                              value={v.quant}
                            >
                              {displayQuant(v.quant)} ·{" "}
                              {formatSize(v.sizeMb, appLanguage)}
                              {v.diskContext ? (L ? ' · с SSD, скорость зависит от диска' : ' · SSD paging, speed varies') : !v.fits ? L ? ' · память уточнится при запуске' : ' · memory checked at launch' : ''}
                              {v.recommended
                                ? L
                                  ? " · рекомендуется"
                                  : " · recommended"
                                : ""}
                            </option>
                          ),
                        )}
                      </select>
                      <SetupIcon name="chevron" />
                    </div>
                  </label>
                  <div className="setup-download-size">
                    <SetupIcon name="download" />
                    <div>
                      <strong>{selectedSize}</strong>
                      <span>
                        {L ? "размер файлов модели" : "model download size"}
                      </span>
                    </div>
                  </div>
                </div>
                <p className="setup-hint">
                  {selectedQuant.startsWith("4-")
                    ? L
                      ? "Qwen4 использует GPU для вычислений, RAM и mmap — для n-gram-таблицы. Файлы включают обе части модели."
                      : "Qwen4 uses GPU compute and host memory / mmap for its n-gram table. The size includes both model shards."
                    : L
                      ? "Более точное квантование требует больше памяти. Уже скачанные файлы будут использованы повторно."
                      : "Higher precision needs more memory. Existing model files will be reused."}
                </p>
              </section>
              <section className="setup-panel">
                <div className="setup-section-title">
                  <span className="setup-section-number">02</span>
                  <div>
                    <h2>{L ? "Ресурсы и контекст" : "Hardware & context"}</h2>
                    <p>
                      {L
                        ? "Настройте баланс скорости и объёма задачи"
                        : "Balance speed with room for larger tasks"}
                    </p>
                  </div>
                  <SetupIcon name="hardware" />
                </div>
                <div className="setup-hardware-summary">
                  <span className="setup-live-dot" />
                  <span>
                    {resources
                      ? `${formatSize(resources.ramTotalMb, appLanguage)} RAM`
                      : L
                        ? "Определяем ресурсы…"
                        : "Detecting hardware…"}
                  </span>
                  <span className="setup-summary-divider" />
                  <span>
                    {availableGpus.length
                      ? `${availableGpus.length} GPU`
                      : L
                        ? "Процессор"
                        : "CPU"}
                  </span>
                </div>
                <div className="setup-form-row setup-hardware-fields">
                  <label className="setup-field">
                    <span>{L ? "Вычисления" : "Compute device"}</span>
                    <div className="setup-select-wrap">
                      <select
                        value={
                          selectedGpuMode === "split"
                            ? "split"
                            : String(selectedGpuIndex)
                        }
                        disabled={!availableGpus.length}
                        onChange={async (e) => {
                          const split = e.target.value === "split";
                          const index = split
                            ? selectedGpuIndex
                            : Number(e.target.value);
                          setSelectedGpuMode(split ? "split" : "single");
                          setSelectedGpuIndex(index);
                          await refreshVariantsForGpu(
                            split ? "split" : "single",
                            index,
                          );
                        }}
                      >
                        {availableGpus.length ? (
                          availableGpus.map((g) => (
                            <option key={g.index} value={g.index}>
                              GPU {g.index} ·{" "}
                              {g.name.replace("NVIDIA GeForce ", "")} ·{" "}
                              {formatSize(g.vramTotalMb, appLanguage)}
                            </option>
                          ))
                        ) : (
                          <option value={selectedGpuIndex}>
                            {L ? "Процессор · CPU" : "Processor · CPU"}
                          </option>
                        )}
                        {hasMultipleGpus && (
                          <option value="split">
                            {L
                              ? "Все видеокарты · больше памяти"
                              : "All GPUs · more memory"}
                          </option>
                        )}
                      </select>
                      <SetupIcon name="chevron" />
                    </div>
                  </label>
                  <label className="setup-field">
                    <span>{L ? "Окно контекста" : "Context window"}</span>
                    <div className="setup-select-wrap">
                      <select
                        value={selectedCtx}
                        onChange={(e) =>
                          handleSelectCtx(Number(e.target.value))
                        }
                      >
                        {availableCtxOptions.map((o) => (
                          <option key={o.value} value={o.value}>
                            {formatCtx(o.value)} ·{" "}
                            {o.value.toLocaleString(
                              appLanguage === "ru" ? "ru-RU" : "en-US",
                            )}{" "}
                            {L ? "токенов" : "tokens"}
                          </option>
                        ))}
                      </select>
                      <SetupIcon name="chevron" />
                    </div>
                  </label>
                </div>
                {selectedFamilyId === 'qwen4-35b-a3b' && <Qwen4MemoryControl availableRamMb={resources?.ramAvailableMb} context={selectedCtx} compact={selected?.compactCuda} language={appLanguage}
                  pagingStatus={selected?.pagingStatus} enabled={saveVram} onChange={enabled=>{
                    setSaveVram(enabled);
                    setModelMode('manual');
                    void persistSelection({qwen4SaveVram:enabled,lastQuant:selectedQuant,modelSelectionMode:'manual'});
                  }}/>}
                <p className="setup-hint">
                  {selectedGpuMode === "split"
                    ? L
                      ? "Несколько GPU дают больше памяти. Скорость генерации не обязательно будет выше."
                      : "Multiple GPUs provide more memory. Generation may not be faster."
                    : selectedGpu
                      ? L
                        ? `На выбранной GPU свободно ${formatSize(selectedGpu.vramFreeMb, appLanguage)}. Большой контекст требует больше памяти и времени.`
                        : `${formatSize(selectedGpu.vramFreeMb, appLanguage)} free on the selected GPU. Larger contexts need more memory and time.`
                      : L
                        ? "Модель будет работать в RAM на процессоре. Генерация может занять больше времени."
                        : "The model will run in system RAM on the CPU. Generation may take longer."}
                </p>
              </section>
              <section className="setup-panel setup-search-panel">
                <span className="setup-search-icon">
                  <SetupIcon name="globe" />
                </span>
                <div>
                  <h2>{L ? "Поиск в интернете" : "Web search"}</h2>
                  <p>
                    {savedWebSearchProvider === "custom-searxng" && savedSearxngBaseUrl
                      ? (L ? "Запросы отправляются на ваш сервер SearXNG." : "Queries go to your SearXNG server.")
                      : savedWebSearchProvider === "managed-searxng"
                        ? (L ? "SearXNG работает через Docker и отправляет запросы поисковым системам." : "SearXNG runs in Docker and sends queries to search engines.")
                        : (L ? "Приложение установит SearXNG и свой Python без Docker. Поисковые запросы уходят во внешние сервисы." : "The app installs SearXNG and a private Python without Docker. Search queries go to external services.")}
                  </p>
                </div>
                <button
                  type="button"
                  role="switch"
                  disabled={!resources}
                  aria-checked={useSearxngSearch}
                  aria-label={L ? "Поиск в интернете" : "Web search"}
                  className="setup-toggle"
                  onClick={toggleSearch}
                >
                  <span />
                </button>
              </section>
            </fieldset>
            <p className="setup-local-note">
              <SetupIcon name="hardware" />
              {L
                ? "Модель работает локально. Движок и файлы скачиваются только при необходимости."
                : "Your model runs locally. The engine and weights are downloaded only when needed."}
            </p>
          </div>
          <aside className="setup-side">
            <SetupBackendUpdate
              language={appLanguage}
              quant={selectedQuant}
              disabled={isRunning || phase === "done"}
              installedReady={status?.llamaReady}
              onBusy={(busy) => {
                setBackendBusy(busy);
                if (busy) setStartTime(Date.now());
              }}
              onTag={setBackendTag}
              onUpdated={() => {
                void window.api.getModelVariants({gpuMode:selectedGpuMode,gpuIndex:selectedGpuIndex})
                  .then(setVariants).catch(error=>{setError(setupErrorText(error));setPhase("error")});
                setError(null);
                setPhase("idle");
              }}
            />
            <section className="setup-panel setup-launch-panel">
              <div className="setup-readiness-heading">
                <h2>{stageLabel}</h2>
                {isRunning && <span className="setup-spinner" />}
                {phase === "done" && (
                  <span className="setup-ready-check">
                    <SetupIcon name="check" />
                  </span>
                )}
              </div>
              <div className="setup-readiness">
                {readiness.map((s, i) => (
                  <div
                    className={`setup-ready-row ${currentStep === i ? "is-active" : ""}`}
                    key={s.title}
                  >
                    <span
                      className={`setup-step-icon ${s.ready ? "is-ready" : ""}`}
                    >
                      {s.ready ? (
                        <SetupIcon name="check" />
                      ) : (
                        <SetupIcon name={s.icon} />
                      )}
                    </span>
                    <div>
                      <strong>{s.title}</strong>
                      <span>{s.detail}</span>
                    </div>
                    {currentStep === i && <span className="setup-live-dot" />}
                  </div>
                ))}
              </div>
              {phase === "downloading" && downloadProgress && (
                <div
                  className="setup-progress"
                  aria-label={L ? "Загрузка модели" : "Model download"}
                >
                  <div>
                    <span>
                      {formatSize(downloadProgress.downloadedMb, appLanguage)} /{" "}
                      {formatSize(downloadProgress.totalMb, appLanguage)}
                    </span>
                    <strong>{Math.round(downloadProgress.percent)}%</strong>
                  </div>
                  <progress
                    max={100}
                    value={Math.max(0, Math.min(100, downloadProgress.percent))}
                  />
                </div>
              )}
              {error && (
                <div role="alert" className="setup-error">
                  <strong>
                    {L
                      ? "Не удалось завершить запуск"
                      : "Setup needs attention"}
                  </strong>
                  <p>{error}</p>
                </div>
              )}
              <button
                type="button"
                className="setup-launch"
                disabled={isRunning || backendRequired || (!selection.canAttemptLaunch&&!needsDeviceDetection)}
                onClick={phase === "done" ? onComplete : handleStart}
              >
                {isRunning ? (
                  <>
                    <span className="setup-spinner" />
                    {backendBusy
                      ? L
                        ? "Обновляем движок…"
                        : "Updating engine…"
                      : L
                        ? "Подготавливаем…"
                        : "Preparing…"}
                  </>
                ) : (
                  <>
                    {phase === "done"
                      ? L
                        ? "Перейти к задачам"
                        : "Open workspace"
                      : phase === "error"
                        ? L ? "Повторить запуск" : "Try again"
                        : L
                          ? "Запустить агента"
                          : "Launch agent"}
                    <SetupIcon name="arrow" />
                  </>
                )}
              </button>
              <p
                className={`setup-action-hint ${backendRequired ? "needs-action" : ""}`}
              >
                {backendRequired
                  ? L
                    ? "Сначала обновите движок кнопкой выше."
                    : "Update the engine above to continue."
                  : phase === "done"
                    ? L
                      ? "Модель загружена. Можно начать первую задачу."
                      : "Your model is ready for its first task."
                    : isRunning
                      ? L
                        ? "Не закрывайте приложение."
                        : "Keep the app open."
                      : L
                        ? "Скачанные модели не загружаются повторно."
                        : "Existing model files will not be downloaded again."}
                {isRunning && elapsedStr ? ` · ${elapsedStr}` : ""}
              </p>
              {phase !== "done" && (
                <button
                  type="button"
                  className="setup-skip"
                  disabled={isRunning}
                  onClick={onComplete}
                >
                  {L
                    ? "Открыть без запуска модели"
                    : "Open without starting a model"}
                </button>
              )}
            </section>
            {logs.length > 0 && (
              <details className="setup-logs">
                <summary>
                  {L ? "Журнал подготовки" : "Setup log"}
                  <span>{logs.length}</span>
                </summary>
                <div ref={logRef}>
                  {logs.map((line, i) => (
                    <p key={i}>{line}</p>
                  ))}
                </div>
              </details>
            )}
          </aside>
        </div>
      </div>
    </div>
  );
}

function SetupIcon({ name }: { name: string }) {
  const paths: Record<string, string> = {
    spark: "M12 3l2.2 6.8L21 12l-6.8 2.2L12 21l-2.2-6.8L3 12l6.8-2.2L12 3Z",
    chip: "M8 3v3m8-3v3M8 18v3m8-3v3M3 8h3m-3 8h3m12-8h3m-3 8h3M7 6h10a1 1 0 0 1 1 1v10a1 1 0 0 1-1 1H7a1 1 0 0 1-1-1V7a1 1 0 0 1 1-1Zm3 4h4v4h-4Z",
    hardware: "M4 5h16v12H4V5Zm4 16h8m-4-4v4",
    globe:
      "M21 12a9 9 0 1 1-18 0 9 9 0 0 1 18 0ZM3 12h18M12 3c4 4 4 14 0 18-4-4-4-14 0-18Z",
    download: "M12 3v12m-5-5 5 5 5-5M4 16v5h16v-5",
    check: "m5 12 4 4L19 6",
    arrow: "M4 12h16m-6-6 6 6-6 6",
    chevron: "m6 9 6 6 6-6",
  };
  return (
    <svg
      aria-hidden="true"
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.6"
      strokeLinecap="round"
      strokeLinejoin="round"
    >
      <path d={paths[name] ?? paths.chip} />
    </svg>
  );
}
