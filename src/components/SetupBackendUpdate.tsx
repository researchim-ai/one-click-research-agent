import { useEffect, useRef, useState } from "react";
import {
  isKnownUnsupportedQwen4Backend,
  QWEN4_MIN_BACKEND_BUILD,
} from "../../backend-compatibility";

interface Props {
  language: "ru" | "en";
  quant: string;
  installedReady?: boolean;
  disabled: boolean;
  onBusy: (busy: boolean) => void;
  onTag: (tag: string | null) => void;
  onUpdated: (tag: string | null) => void;
}

export function setupErrorText(error: unknown): string {
  return String((error as Error)?.message ?? error)
    .replace(/^Error invoking remote method '[^']+':\s*/, "")
    .replace(/^Error:\s*/, "");
}

export function SetupBackendUpdate({
  language,
  quant,
  disabled,
  installedReady,
  onBusy,
  onTag,
  onUpdated,
}: Props) {
  const ru = language === "ru";
  const [info, setInfo] = useState<{
    installed: boolean;
    variant?: string | null;
    tag: string | null;
  } | null>(null);
  const [busy, setBusy] = useState(false);
  const [progress, setProgress] = useState("");
  const [error, setError] = useState("");
  const [done, setDone] = useState(false);
  const locked = useRef(false);
  const infoRequest = useRef(0);
  useEffect(() => {
    let active = true;
    const request = ++infoRequest.current;
    window.api
      .getLlamaInfo(false)
      .then((next) => {
        if (active && request === infoRequest.current && !locked.current) {
          setInfo(next);
          onTag(next.installed ? next.tag : null);
        }
      })
      .catch(() => {});
    return () => {
      active = false;
    };
  }, [onTag, installedReady]);
  const incompatible =
    info?.installed && quant.startsWith("4-") && isKnownUnsupportedQwen4Backend(info.tag);

  async function update(target?: "cuda") {
    if (locked.current || disabled) return;
    locked.current = true;
    infoRequest.current++;
    setBusy(true);
    onBusy(true);
    setError("");
    setDone(false);
    setProgress("");
    let off: (() => void) | undefined;
    try {
      off = window.api.onBuildStatus(setProgress);
      const result = target ? await window.api.updateLlama(target) : await window.api.updateLlama();
      infoRequest.current++;
      setInfo({ installed: true, tag: result.tag, variant: result.variant });
      onTag(result.tag);
      setDone(true);
      onUpdated(result.tag);
    } catch (e) {
      setError(setupErrorText(e));
    } finally {
      off?.();
      locked.current = false;
      setBusy(false);
      onBusy(false);
    }
  }

  return (
    <section
      aria-label={ru ? "Движок модели" : "Model engine"}
      className={`setup-engine ${incompatible ? "needs-update" : ""}`}
    >
      <div className="setup-engine-header">
        <span className="setup-engine-symbol" aria-hidden="true">
          {incompatible ? "↑" : "↗"}
        </span>
        <div>
          <h2>{ru ? "Движок модели" : "Model engine"}</h2>
          <p className="setup-engine-version">
            llama-server ·{" "}
            <span>
              {info?.installed === false || (!info && installedReady === false)
                ? (ru ? "установится при запуске" : "installs on launch")
                : info?.tag ?? (ru ? "версия неизвестна" : "version unknown")}
            </span>
            {info?.installed && info.variant && ` · ${info.variant}`}
          </p>
        </div>
      </div>
      {incompatible && (
        <p role="alert" className="setup-engine-warning">
          {ru
            ? `Для Qwen4 нужен b${QWEN4_MIN_BACKEND_BUILD} или новее.`
            : `Qwen4 needs b${QWEN4_MIN_BACKEND_BUILD} or newer.`}
        </p>
      )}
      {(info?.installed ?? installedReady) && <button type="button" onClick={() => void update()} disabled={disabled || busy}>
        {busy
          ? ru
            ? "Обновление движка…"
            : "Updating engine…"
          : ru
            ? "Обновить llama-server"
            : "Update llama-server"}
      </button>}
      {info?.installed && /^win-(cpu|vulkan)-/.test(info.variant ?? "") && (
        <>
          {info.variant?.startsWith("win-cpu-") && (
            <p className="setup-engine-warning">{ru ? "Генерация на процессоре" : "CPU generation"}</p>
          )}
          <button type="button" disabled={disabled || busy} onClick={() => void update("cuda")}>
            {ru ? "Установить CUDA для NVIDIA" : "Install CUDA for NVIDIA"}
          </button>
        </>
      )}
      {busy && (
        <p role="status" className="setup-engine-status">
          {progress ||
            (ru
              ? "Подготовка обновления… Не закрывайте приложение."
              : "Preparing update… Keep the app open.")}
        </p>
      )}
      {error && (
        <p role="alert" className="setup-engine-error">
          {ru ? "Не удалось обновить движок: " : "Engine update failed: "}
          {error}
        </p>
      )}
      {done && (
        <p role="status" className="setup-engine-done">
          {ru
            ? `Движок готов (${info?.tag ?? "—"}). Нажмите «Запустить агента».`
            : `Engine ready (${info?.tag ?? "—"}). Press Launch agent.`}
        </p>
      )}
    </section>
  );
}
