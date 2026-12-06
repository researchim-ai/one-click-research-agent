// @vitest-environment jsdom
import { afterEach, expect, it, vi } from "vitest";
import { createElement, act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { SetupWizard } from "../src/components/SetupWizard";
import { MODEL_FAMILIES, MODEL_VARIANTS } from "../electron/resources";

let root: Root, container: HTMLDivElement;
const flush = async (fn: () => unknown) => {
  await act(async () => {
    fn();
    await new Promise((r) => setTimeout(r, 0));
  });
};
function button(name: string) {
  const b = [...container.querySelectorAll("button")].find(
    (b) => b.textContent === name,
  );
  if (!b) throw new Error("Missing button " + name);
  return b;
}
async function mount(
  options: {
    tag?: string;
    language?: "ru" | "en";
    update?: () => Promise<any>;
    start?: () => Promise<any>;
    provider?: string;
  } = {},
) {
  (globalThis as any).IS_REACT_ACT_ENVIRONMENT = true;
  let tag = options.tag ?? "b10061";
  const off = vi.fn();
  const api = {
    getConfig: vi.fn(async () => ({
      lastQuant: "4-UD-Q3_K_XL",
      ctxSize: 131072,
      gpuMode: "single",
      gpuIndex: 1,
      webSearchProvider: options.provider ?? "disabled",
    })),
    detectResources: vi.fn(async () => ({
      ramTotalMb: 65536,
      ramAvailableMb: 54000,
      gpus: [
        { index: 1, name: "RTX 3090", vramTotalMb: 24576, vramFreeMb: 23552 },
      ],
    })),
    getModelFamilies: vi.fn(async () => MODEL_FAMILIES),
    getModelVariants: vi.fn(async () =>
      MODEL_VARIANTS.filter((v) =>
        MODEL_FAMILIES.some((f) => f.defaultQuant === v.quant),
      ).map((v) => ({
        ...v,
        fits: true,
        maxCtx: 131072,
        selectableMaxCtx: 262144,
        fullGpuMaxCtx: 131072,
        mode: "full_gpu",
        recommended: v.family === "qwen3.8-27b",
      })),
    ),
    selectModelVariant: vi.fn(async () => {}),
    saveConfig: vi.fn(async () => {}),
    getLlamaInfo: vi.fn(async () => ({ tag, installed: true })),
    onBuildStatus: vi.fn(() => off),
    updateLlama: vi.fn(
      options.update ??
        (async () => {
          tag = "b12977";
          return {
            previousTag: "b10061",
            tag,
            updated: true,
            restarted: false,
            wasRunning: false,
          };
        }),
    ),
    ensureLlama: vi.fn(async () => {}),
    ensureWebSearch: vi.fn(async () => ({})),
    getStatus: vi.fn(async () => ({
      llamaReady: true,
      modelDownloaded: true,
      serverRunning: false,
    })),
    downloadModel: vi.fn(async () => "/models/model.gguf"),
    startServer: vi.fn(options.start ?? (async () => {})),
  };
  (window as any).api = api;
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
  await flush(() =>
    root.render(
      createElement(SetupWizard, {
        status: { llamaReady: true, modelDownloaded: true } as any,
        downloadProgress: null,
        buildStatus: null,
        onComplete: vi.fn(),
        appLanguage: options.language ?? "ru",
      }),
    ),
  );
  return { api, off };
}
afterEach(async () => {
  if (root) await act(async () => root.unmount());
  container?.remove();
  delete (window as any).api;
});
it("lets a first-run user update an old engine explicitly, then starts with existing Qwen4 weights", async () => {
  const { api, off } = await mount();
  expect(container.textContent).toContain("b10061");
  expect(container.textContent).toContain("b12969");
  expect(button("Запустить агента").disabled).toBe(true);
  expect(api.updateLlama).not.toHaveBeenCalled();
  expect(api.downloadModel).not.toHaveBeenCalled();
  await flush(() => button("Обновить llama-server").click());
  expect(api.updateLlama).toHaveBeenCalledOnce();
  expect(off).toHaveBeenCalledOnce();
  expect(container.textContent).toContain("Движок готов (b12977)");
  expect(button("Запустить агента").disabled).toBe(false);
  expect(api.startServer).not.toHaveBeenCalled();
  await flush(() => button("Запустить агента").click());
  expect(api.startServer).toHaveBeenCalledOnce();
  expect(api.downloadModel).not.toHaveBeenCalled();
  expect(api.ensureLlama).not.toHaveBeenCalled();
  expect(container.textContent).toContain("Всё готово к работе");
});
it("makes update failures readable and retryable without auto-updating or bypassing compatibility", async () => {
  const { api } = await mount({
    update: async () => {
      throw new Error(
        "Error invoking remote method 'update-llama': Error: Нет соединения с GitHub",
      );
    },
  });
  await flush(() => button("Обновить llama-server").click());
  expect(container.textContent).toContain(
    "Не удалось обновить движок: Нет соединения с GitHub",
  );
  expect(container.textContent).not.toContain("Error invoking remote method");
  expect(button("Запустить агента").disabled).toBe(true);
  expect(button("Обновить llama-server").disabled).toBe(false);
  expect(api.updateLlama).toHaveBeenCalledOnce();
  expect(api.startServer).not.toHaveBeenCalled();
});
it("locks configuration and launch while the manual update is running", async () => {
  let resolve!: (x: any) => void;
  const pending = new Promise((r) => {
    resolve = r;
  });
  const { api } = await mount({ update: () => pending });
  await flush(() => button("Обновить llama-server").click());
  expect(
    (container.querySelector("fieldset") as HTMLFieldSetElement).disabled,
  ).toBe(true);
  expect(button("Открыть без запуска модели").disabled).toBe(true);
  expect(button("Обновление движка…").disabled).toBe(true);
  expect(api.startServer).not.toHaveBeenCalled();
  await flush(() =>
    resolve({
      tag: "b12977",
      updated: true,
      restarted: false,
      wasRunning: false,
    }),
  );
  expect(button("Запустить агента").disabled).toBe(false);
});
it("renders the setup and recovery controls in English without leaking Russian catalog descriptions", async () => {
  await mount({ language: "en" });
  expect(container.textContent).toContain("Start with your model.");
  expect(button("Update llama-server")).toBeDefined();
  expect(button("Launch agent").disabled).toBe(true);
  expect(container.textContent).not.toMatch(/[А-Яа-яЁё]/);
});
it("shows a clean start error and reuses downloaded weights on retry", async () => {
  const start = vi
    .fn()
    .mockRejectedValueOnce(
      new Error(
        "Error invoking remote method 'start-server': Error: Сервер не запустился",
      ),
    )
    .mockResolvedValue(undefined);
  const { api } = await mount({ tag: "b12977", start });
  await flush(() => button("Запустить агента").click());
  expect(container.textContent).toContain("Сервер не запустился");
  expect(container.textContent).not.toContain("Error invoking remote method");
  await flush(() => button("Повторить запуск").click());
  expect(start).toHaveBeenCalledTimes(2);
  expect(api.downloadModel).not.toHaveBeenCalled();
  expect(api.updateLlama).not.toHaveBeenCalled();
  expect(container.textContent).toContain("Всё готово к работе");
});

it.each(['ru', 'en'] as const)('uses the ordinary retry button for current memory shortage in %s', async language => {
  const start = vi.fn().mockRejectedValueOnce(new Error('[GPU_MEMORY_RECOVERY_NOT_READY] GPU 1: free VRAM 84 MiB < 2048 MiB'))
    .mockResolvedValue(undefined)
  const { api } = await mount({ tag: 'b12977', language, start })
  await flush(() => button(language === 'ru' ? 'Запустить агента' : 'Launch agent').click())
  expect(start).toHaveBeenCalledTimes(1)
  expect(container.textContent).toContain(language === 'ru' ? '2 ГиБ' : '2 GiB')
  expect(container.textContent).not.toContain('[GPU_MEMORY_RECOVERY_NOT_READY]')
  expect(container.textContent).not.toContain('Check GPU and retry')
  expect(container.textContent).not.toContain('Проверить GPU и повторить')
  if (language === 'en') expect(container.textContent).not.toMatch(/[А-Яа-яЁё]/)
  await flush(() => button(language === 'ru' ? 'Повторить запуск' : 'Try again').click())
  expect(start).toHaveBeenLastCalledWith()
  expect(api.downloadModel).not.toHaveBeenCalled()
  expect(api.updateLlama).not.toHaveBeenCalled()
})
it("ignores a stale installed-version response that arrives after the user updates the engine", async () => {
  let resolve!: (x: any) => void;
  const pending = new Promise((r) => {
    resolve = r;
  });
  const { api } = await mount();
  api.getLlamaInfo.mockImplementationOnce(() => pending as any);
  // Re-mount to issue a delayed read from an older backend installation.
  await act(async () => root.unmount());
  root = createRoot(container);
  await flush(() =>
    root.render(
      createElement(SetupWizard, {
        status: { llamaReady: true, modelDownloaded: true } as any,
        downloadProgress: null,
        buildStatus: null,
        onComplete: vi.fn(),
        appLanguage: "ru",
      }),
    ),
  );
  await flush(() => button("Обновить llama-server").click());
  await flush(() => resolve({ tag: "b10061", installed: true }));
  expect(container.textContent).toContain("b12977");
  expect(container.textContent).not.toContain("b10061");
  expect(button("Запустить агента").disabled).toBe(false);
});

it('prepares search with a private Python by default, without requiring Docker',async()=>{
 const {api}=await mount({tag:'b12977'})
 await flush(()=>container.querySelector<HTMLButtonElement>('[role="switch"][aria-label="Поиск в интернете"]')!.click())
 await flush(()=>button('Запустить агента').click())
 expect(api.saveConfig).toHaveBeenCalledWith(expect.objectContaining({webSearchProvider:'native-searxng'}))
 expect(api.ensureWebSearch).toHaveBeenCalledWith(expect.objectContaining({webSearchProvider:'native-searxng'}))
})
it('preserves an explicitly configured Docker backend',async()=>{
 const {api}=await mount({tag:'b12977',provider:'managed-searxng'})
 await flush(()=>button('Запустить агента').click())
 expect(api.ensureWebSearch).toHaveBeenCalledWith(expect.objectContaining({webSearchProvider:'managed-searxng'}))
})
