// @vitest-environment jsdom
import { afterEach, expect, it, vi } from "vitest";
import { createElement, act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { SetupWizard } from "../src/components/SetupWizard";
import { SettingsPanel } from "../src/components/SettingsPanel";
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
    variant?: string;
    language?: "ru" | "en";
    update?: () => Promise<any>;
    start?: () => Promise<any>;
    provider?: string;
    config?: Record<string,unknown>;
    variants?: any[];
    resources?: any;
    llamaReady?: boolean;
    modelDownloaded?: boolean;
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
      ...options.config,
    })),
    detectResources: vi.fn(async () => (options.resources ?? {
      ramTotalMb: 65536,
      ramAvailableMb: 54000,
      gpus: [
        { index: 1, name: "RTX 3090", vramTotalMb: 24576, vramFreeMb: 23552 },
      ],
    })),
    getModelFamilies: vi.fn(async () => MODEL_FAMILIES),
    getModelVariants: vi.fn(async () =>
      options.variants ?? MODEL_VARIANTS.filter((v) =>
        MODEL_FAMILIES.some((f) => f.defaultQuant === v.quant),
      ).map((v) => ({
        ...v,
        pagingStatus: options.llamaReady === false ? "pending" : options.resources?.cudaAvailable ? "ready" : "cpu",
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
    getLlamaInfo: vi.fn(async () => ({ tag, installed: options.llamaReady ?? true, variant: options.variant })),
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
    ensureWebSearch: vi.fn(async () => ({ healthy: true, detail: "Ready" })),
    getStatus: vi.fn(async () => ({
      llamaReady: true,
      modelDownloaded: options.modelDownloaded ?? true,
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
        status: { llamaReady: options.llamaReady ?? true, modelDownloaded: options.modelDownloaded ?? true } as any,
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
  expect(container.querySelector<HTMLDetailsElement>(".setup-logs")?.open).toBe(false);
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
  expect(container.textContent).toContain(language === 'ru' ? '84 МиБ' : '84 MiB')
  expect(container.textContent).not.toContain(language === 'ru' ? 'нужен резерв 2 ГиБ' : 'requires a 2 GiB reserve')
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

it('installs the missing engine, search and weights from a single launch even with stale version metadata',async()=>{
 const {api}=await mount({llamaReady:false,modelDownloaded:false,provider:'native-searxng'})
 expect(container.querySelector('[aria-label="Поиск в интернете"]')?.getAttribute('aria-checked')).toBe('true')
 expect(container.textContent).toContain('установится при запуске')
 expect(container.textContent).not.toContain('Обновить llama-server')
 expect(api.ensureWebSearch).not.toHaveBeenCalled()
 await flush(()=>button('Запустить агента').click())
 const operations=[api.ensureLlama,api.ensureWebSearch,api.downloadModel,api.startServer]
 for (const op of operations) expect(op).toHaveBeenCalledOnce()
 const order=operations.map(op=>op.mock.invocationCallOrder[0])
 expect(order).toEqual([...order].sort((a,b)=>a-b))
 expect(api.updateLlama).not.toHaveBeenCalled()
 expect(api.saveConfig).toHaveBeenCalledWith(expect.objectContaining({webSearchProvider:'native-searxng'}))
})
it('can opt out before first launch and avoids preparing search',async()=>{
 const {api}=await mount({llamaReady:false,provider:'native-searxng'})
 await flush(()=>container.querySelector<HTMLButtonElement>('[role="switch"][aria-label="Поиск в интернете"]')!.click())
 expect(api.saveConfig).toHaveBeenCalledWith({webSearchProvider:'disabled'})
 await flush(()=>button('Запустить агента').click())
 expect(api.saveConfig).toHaveBeenCalledWith(expect.objectContaining({webSearchProvider:'disabled',lastQuant:'4-UD-Q3_K_XL'}))
 expect(api.ensureWebSearch).not.toHaveBeenCalled()
 expect(api.startServer).toHaveBeenCalledOnce()
})
it.each(['timeout','unhealthy'])('keeps the agent usable after native search %s and leaves on-demand search enabled',async failure=>{
 const {api}=await mount({tag:'b13602',provider:'native-searxng'})
 if(failure==='timeout') api.ensureWebSearch.mockRejectedValueOnce(new Error('timeout'))
 else api.ensureWebSearch.mockResolvedValueOnce({healthy:false,detail:'unavailable'})
 await flush(()=>button('Запустить агента').click())
 expect(api.startServer).toHaveBeenCalledOnce()
 expect(container.textContent).toContain('Повторим при первом поиске')
 expect(container.textContent).not.toContain('SearXNG · готов')
 expect(api.saveConfig).not.toHaveBeenCalledWith(expect.objectContaining({webSearchProvider:'disabled'}))
})
it('enables search with a private Python from an opted-out profile, without requiring Docker',async()=>{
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

it.each([65536,262144,1048576])('defaults to 128K or the smaller available context (%i), without automation switches',async maxCtx=>{
 const variants=MODEL_VARIANTS.filter(v=>['27-UD-Q3_K_XL','27-UD-Q4_K_XL'].includes(v.quant)).map(v=>({...v,fits:true,maxCtx,selectableMaxCtx:maxCtx,fullGpuMaxCtx:maxCtx,mode:'full_gpu',recommended:v.quant==='27-UD-Q3_K_XL'}))
 const {api}=await mount({config:{lastQuant:'27-UD-Q4_K_XL',ctxSize:null,modelSelectionMode:'auto',contextSelectionMode:'auto'},variants})
 expect(api.selectModelVariant).toHaveBeenLastCalledWith('27-UD-Q3_K_XL')
 expect(container.textContent).not.toContain('Подбирать модель автоматически')
 expect(container.textContent).not.toContain('Стартовый контекст автоматически')
 const context=[...container.querySelectorAll('select')].find(e=>[...e.options].some(o=>o.value==='32768'))!
 expect(context.value).toBe(String(Math.min(131072,maxCtx)))
 await flush(()=>button('Запустить агента').click())
 expect(api.saveConfig).toHaveBeenCalledWith(expect.objectContaining({lastQuant:'27-UD-Q3_K_XL',ctxSize:Math.min(131072,maxCtx),modelSelectionMode:'auto',contextSelectionMode:'auto'}))
})
it('explains a retired 9B selection, hides it from choices and requires choosing a supported model',async()=>{
 const {api}=await mount({tag:'b13026',config:{lastQuant:'9B-UD-Q3_K_XL',ctxSize:null,modelSelectionMode:'manual',contextSelectionMode:'auto'}})
 expect(button('Запустить агента').disabled).toBe(true)
 expect(container.querySelector('[role="alert"]')?.textContent).toContain('больше не входит в каталог')
 expect(container.textContent).not.toContain('Qwen3.5-9B')
 expect([...container.querySelectorAll('option')].some(o=>o.value.startsWith('9B-'))).toBe(false)
 await flush(()=>([...container.querySelectorAll<HTMLButtonElement>('.setup-model')].find(b=>b.querySelector('strong')?.textContent==='Qwen3.8-27B')!).click())
 expect(api.selectModelVariant).toHaveBeenLastCalledWith('27-UD-Q4_K_XL')
 expect(button('Запустить агента').disabled).toBe(false)
 expect(api.downloadModel).not.toHaveBeenCalled()
})
it('keeps an unavailable manual choice visible until the user changes quantization and context directly',async()=>{
 const variants=MODEL_VARIANTS.filter(v=>['27-UD-Q3_K_XL','27-UD-Q4_K_XL'].includes(v.quant)).map(v=>({...v,fits:v.quant==='27-UD-Q3_K_XL',maxCtx:32768,selectableMaxCtx:65536,fullGpuMaxCtx:32768,mode:'full_gpu',recommended:v.quant==='27-UD-Q3_K_XL'}))
 const {api}=await mount({config:{lastQuant:'27-UD-Q4_K_XL',ctxSize:131072,modelSelectionMode:'manual',contextSelectionMode:'manual'},variants})
 expect(api.selectModelVariant).toHaveBeenLastCalledWith('27-UD-Q4_K_XL')
 expect(button('Запустить агента').disabled).toBe(true)
 expect(container.querySelector('[role="alert"]')?.textContent).toContain('выходит за пределы модели')
 const quant=[...container.querySelectorAll('select')].find(e=>[...e.options].some(o=>o.value==='27-UD-Q3_K_XL'))!
 await flush(()=>{quant.value='27-UD-Q3_K_XL';quant.dispatchEvent(new Event('change',{bubbles:true}))})
 const context=[...container.querySelectorAll('select')].find(e=>[...e.options].some(o=>o.value==='32768'))!
 await flush(()=>{context.value='32768';context.dispatchEvent(new Event('change',{bubbles:true}))})
 expect(api.selectModelVariant).toHaveBeenLastCalledWith('27-UD-Q3_K_XL')
 expect(button('Запустить агента').disabled).toBe(false)
 expect(api.saveConfig).toHaveBeenCalledWith(expect.objectContaining({modelSelectionMode:'manual',lastQuant:'27-UD-Q3_K_XL'}))
 expect(api.saveConfig).toHaveBeenCalledWith(expect.objectContaining({contextSelectionMode:'manual',ctxSize:32768}))
})
it('allows a Q2 launch attempt when the estimate is negative, downloading the explicit quant first',async()=>{
 const variants=MODEL_VARIANTS.filter(v=>['27-UD-Q2_K_XL','27-UD-Q4_K_XL'].includes(v.quant)).map(v=>({...v,fits:v.quant!=='27-UD-Q2_K_XL',recommended:v.quant==='27-UD-Q4_K_XL',maxCtx:32768,selectableMaxCtx:32768,fullGpuMaxCtx:0,mode:'hybrid'}))
 const {api}=await mount({tag:'b13026',modelDownloaded:false,variants,config:{lastQuant:'27-UD-Q4_K_XL',ctxSize:null,modelSelectionMode:'manual',contextSelectionMode:'auto'}})
 const quant=[...container.querySelectorAll('select')].find(e=>[...e.options].some(o=>o.value==='27-UD-Q2_K_XL'))!
 expect([...quant.options].find(o=>o.value==='27-UD-Q2_K_XL')!.disabled).toBe(false)
 await flush(()=>{quant.value='27-UD-Q2_K_XL';quant.dispatchEvent(new Event('change',{bubbles:true}))})
 expect(api.selectModelVariant).toHaveBeenLastCalledWith('27-UD-Q2_K_XL')
 expect(button('Запустить агента').disabled).toBe(false)
 await flush(()=>button('Запустить агента').click())
 expect(api.downloadModel).toHaveBeenCalledOnce()
 expect(api.startServer).toHaveBeenCalledOnce()
 expect(api.ensureLlama).not.toHaveBeenCalled()
 expect(api.ensureWebSearch).not.toHaveBeenCalled()
 expect(api.downloadModel.mock.invocationCallOrder[0]).toBeLessThan(api.startServer.mock.invocationCallOrder[0])
})
it('keeps low-memory quants clickable in Settings while another model is selected',async()=>{
 const variants=MODEL_VARIANTS.filter(v=>['27-UD-Q2_K_XL','27-UD-Q4_K_XL'].includes(v.quant)).map(v=>({...v,fits:v.quant!=='27-UD-Q2_K_XL',recommended:v.quant==='27-UD-Q4_K_XL',maxCtx:32768,selectableMaxCtx:32768,fullGpuMaxCtx:0,mode:'hybrid'}))
 const {api}=await mount({tag:'b13026',variants,config:{lastQuant:'27-UD-Q4_K_XL',ctxSize:null,modelSelectionMode:'manual',contextSelectionMode:'auto'}})
 Object.assign(api,{getTools:vi.fn(async()=>[]),listPrompts:vi.fn(async()=>[]),getWebSearchStatus:vi.fn(async()=>({provider:'disabled',healthy:false}))})
 await flush(()=>root.render(createElement(SettingsPanel,{open:true,onClose:vi.fn(),language:'ru'})))
 const quant=[...container.querySelectorAll('button')].find(b=>b.textContent?.includes('Q2_K_XL'))!
 expect(quant).toBeDefined();expect(quant.disabled).toBe(false)
 expect(quant.getAttribute('aria-pressed')).toBe('false')
 await flush(()=>quant.click())
 expect(quant.getAttribute('aria-pressed')).toBe('true')
 expect(api.downloadModel).not.toHaveBeenCalled();expect(api.startServer).not.toHaveBeenCalled()
})
it('can install the backend before deciding on an unmeasured AMD GPU, then rechecks selection before any model download',async()=>{
 const unavailable=MODEL_VARIANTS.filter(v=>v.quant==='27-UD-Q3_K_XL').map(v=>({...v,fits:false,recommended:false,maxCtx:0,selectableMaxCtx:0,fullGpuMaxCtx:0,mode:'cpu'}))
 const {api}=await mount({llamaReady:false,config:{lastQuant:'27-UD-Q4_K_XL',ctxSize:null,modelSelectionMode:'auto',contextSelectionMode:'auto'},resources:{ramTotalMb:16384,ramAvailableMb:6000,gpus:[],hasAmdGpu:true,hasVulkanGpu:true},variants:unavailable})
 expect(button('Запустить агента').disabled).toBe(false)
 api.getModelVariants.mockResolvedValue(unavailable.map(v=>({...v,fits:true,recommended:true,maxCtx:32768,selectableMaxCtx:65536,fullGpuMaxCtx:32768,mode:'full_gpu'})))
 await flush(()=>button('Запустить агента').click())
 expect(api.ensureLlama).toHaveBeenCalledOnce()
 expect(api.getModelVariants).toHaveBeenCalledTimes(2)
 expect(api.selectModelVariant).toHaveBeenLastCalledWith('27-UD-Q3_K_XL')
 expect(api.startServer).toHaveBeenCalledOnce()
 expect(api.saveConfig).toHaveBeenCalledWith(expect.objectContaining({lastQuant:'27-UD-Q3_K_XL',ctxSize:32768,modelSelectionMode:'auto'}))
})
it('reports a preference-save failure instead of silently losing the selected automatic/manual mode',async()=>{
 const {api}=await mount({tag:'b13026'})
 api.saveConfig.mockRejectedValueOnce(new Error('Не удалось сохранить выбор'))
 await flush(()=>([...container.querySelectorAll<HTMLButtonElement>('.setup-model')].find(b=>b.querySelector('strong')?.textContent==='Qwen3.8-27B')!).click())
 expect(container.textContent).toContain('Не удалось сохранить выбор')
 expect(api.startServer).not.toHaveBeenCalled()
})

it('offers explicit SSD savings for a full GPU fit and preserves the selected weights',async()=>{
 const {api}=await mount({tag:'b13171',resources:{cudaAvailable:true,ramTotalMb:65536,ramAvailableMb:50000,gpus:[{index:1,name:'RTX 3090',vramTotalMb:24576,vramFreeMb:23552}]}})
 const toggle=[...container.querySelectorAll('label')].find(x=>x.textContent?.includes('Экономить видеопамять'))?.querySelector('input')
 expect(toggle?.checked).toBe(false)
 await flush(()=>toggle!.click())
 expect(api.saveConfig).toHaveBeenCalledWith(expect.objectContaining({qwen4SaveVram:true,lastQuant:'4-UD-Q3_K_XL',modelSelectionMode:'manual'}))
 await flush(()=>button('Запустить агента').click())
 expect(api.startServer).toHaveBeenCalledOnce()
 expect(api.downloadModel).not.toHaveBeenCalled()
})

it('explains SSD mode on hover, focus and click without changing the model settings',async()=>{
 const {api}=await mount({tag:'b13171',resources:{cudaAvailable:true,ramTotalMb:65536,ramAvailableMb:50000,gpus:[{index:1,name:'RTX 3090',vramTotalMb:24576,vramFreeMb:23552}]}})
 const help=button('?')
 const tip=()=>document.querySelector('[role="tooltip"]')
 expect(tip()).toBeNull()
 await flush(()=>help.dispatchEvent(new MouseEvent('mouseover',{bubbles:true})))
 expect(tip()?.textContent).toContain('6,25 ГиБ')
 expect(help.getAttribute('aria-describedby')).toBe(tip()?.id)
 await flush(()=>help.dispatchEvent(new MouseEvent('mouseout',{bubbles:true})))
 expect(tip()).toBeNull()
 await flush(()=>help.focus())
 expect(tip()?.textContent).toContain('оперативной памяти')
 await flush(()=>help.dispatchEvent(new KeyboardEvent('keydown',{key:'Escape',bubbles:true})))
 expect(tip()).toBeNull()
 await flush(()=>help.click())
 expect(tip()?.textContent).toContain('NVMe SSD')
 await flush(()=>help.click())
 expect(tip()).toBeNull()
 expect(api.saveConfig).not.toHaveBeenCalled()
})

it('shows only automatic SSD placement on a compact CUDA laptop even with a stale manual choice',async()=>{
 const q3=MODEL_VARIANTS.find(v=>v.quant==='4-UD-Q3_K_XL')!
 const {api}=await mount({tag:'b13171',config:{lastQuant:'27-UD-Q3_K_XL',modelSelectionMode:'manual',qwen4SaveVram:true},
   resources:{gpus:[{name:'RTX 5070 Ti Laptop',index:1,vramFreeMb:11264,vramTotalMb:12288}],ramTotalMb:16100,ramAvailableMb:4608,cudaAvailable:true},
   variants:[{...q3,fits:false,maxCtx:0,selectableMaxCtx:262144,diskContext:131072,compactCuda:true,recommended:true}]})
 expect(container.querySelectorAll('.setup-model')).toHaveLength(1)
 expect(container.textContent).toContain('SSD / NVMe · автоматический режим')
 expect(container.textContent).toContain('Доступно 4,5 ГиБ ОЗУ')
 expect(container.textContent).toContain('16–32К')
 expect(container.textContent).not.toContain('Экономить видеопамять')
 expect(api.selectModelVariant).toHaveBeenCalledWith(q3.quant)
})

it.each(['cpu','vulkan','unsupported','no-device'] as const)('clears stale SSD savings at Start after a %s fallback, without downloading again',async pagingStatus=>{
 const variant=MODEL_VARIANTS.find(v=>v.quant==='4-UD-Q3_K_XL')!
 const {api}=await mount({tag:'b13602',config:{qwen4SaveVram:true},variants:[{...variant,pagingStatus,fits:true,maxCtx:131072,selectableMaxCtx:262144}],
   resources:{cudaAvailable:true,ramTotalMb:65536,ramAvailableMb:50000,gpus:[{index:1,name:'RTX',vramTotalMb:24576,vramFreeMb:23552}]}})
 expect([...container.querySelectorAll('label')].find(x=>x.textContent?.includes('Экономить видеопамять'))?.querySelector('input')?.disabled).toBe(true)
 expect(container.textContent).toContain('без ограничения видеопамяти')
 await flush(()=>button('Запустить агента').click())
 expect(api.saveConfig).toHaveBeenLastCalledWith(expect.objectContaining({qwen4SaveVram:false,lastQuant:variant.quant}))
 expect(api.downloadModel).not.toHaveBeenCalled()
 expect(api.startServer).toHaveBeenCalledOnce()
})

it('does not offer manual savings before the CUDA engine is installed',async()=>{
 await mount({llamaReady:false,resources:{cudaAvailable:true,ramTotalMb:65536,ramAvailableMb:50000,gpus:[{index:1,name:'RTX',vramTotalMb:24576,vramFreeMb:23552}]}})
 expect([...container.querySelectorAll('label')].find(x=>x.textContent?.includes('Экономить видеопамять'))?.querySelector('input')?.disabled).toBe(true)
})

it.each(['cpu','vulkan','ready'] as const)('shows SSD status for a 16 GiB GPU and 32 GiB host on %s',async pagingStatus=>{
 const variant=MODEL_VARIANTS.find(v=>v.quant==='4-UD-Q3_K_XL')!
 await mount({tag:'b13602',variants:[{...variant,pagingStatus,fits:true,maxCtx:131072,selectableMaxCtx:262144}],
   resources:{cudaAvailable:true,ramTotalMb:32768,ramAvailableMb:24000,gpus:[{index:0,name:'RTX',vramTotalMb:16384,vramFreeMb:15000}]}})
 const toggle=[...container.querySelectorAll('label')].find(x=>x.textContent?.includes('Экономить видеопамять'))?.querySelector('input')
 expect(toggle?.checked).toBe(false)
 expect(toggle?.disabled).toBe(pagingStatus!=='ready')
 if(pagingStatus==='ready'){
  expect(container.textContent).toContain('Для скорости оставьте выключенным')
  await flush(()=>toggle!.click())
  expect(container.textContent).toContain('6,25 ГиБ VRAM')
 }else expect(container.textContent).toContain(pagingStatus.toUpperCase())
})

it("can switch a current Windows CPU build to CUDA without changing versions or downloading weights", async () => {
  const tag = "b13602";
  const { api } = await mount({tag, variant: "win-cpu-x64", update: async () => ({
    tag, previousTag: tag, updated: false, variant: "win-cuda-12.4-x64"
  })});
  expect(container.textContent).toContain("win-cpu-x64");
  expect(api.updateLlama).not.toHaveBeenCalled();
  await flush(() => button("Установить CUDA для NVIDIA").click());
  expect(api.updateLlama).toHaveBeenCalledWith("cuda");
  expect(container.textContent).toContain("win-cuda-12.4-x64");
  expect(container.textContent).not.toContain("Установить CUDA для NVIDIA");
  expect(api.downloadModel).not.toHaveBeenCalled();
});
