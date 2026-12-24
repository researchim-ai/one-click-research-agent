import { inferenceCalibration, type TuningPlan } from './inference-calibration'
import { serviceFetch } from './service-http'
import { execFile, execSync, execFileSync, spawn, ChildProcess } from 'child_process'
import { BrowserWindow } from 'electron'
import fs from 'fs'
import path from 'path'
import https from 'https'
import { replaceFileSync } from './atomic-file'
import { createHash } from 'node:crypto'
import JSZip from 'jszip'
import { pipeline } from 'node:stream/promises'
import { dataDir } from './model-manager'
import * as config from './config'
import { detect, detectAsync, computeOptimalArgs, pickBinaryVariant, applyGpuPreferences, MODEL_VARIANTS } from './resources'
import { usesCompactCudaProfile } from '../model-selection'
import { diskMicrobatch, inferenceFlags, physicalBatchSize, validateDflashMetadata, hostPromptCacheMb } from './inference-options'
import { readGGUFMetadata } from './gguf'
import { isKnownUnsupportedQwen4Backend } from '../backend-compatibility'
import { activateInstall, findExtractedServer, findInstalledServer, readActiveInstall } from './llama-install'
import { resolveAsset, hasBinaryAssets, type ReleaseAsset } from './llama-release'
import type { PagingStatus, ServerLaunchArgs, SystemResources } from './types'
import { appendGpuTelemetry, assertStableGpuLaunch, classifyGpuFault, FailedLaunches, launchFingerprint, readGpuSamples, watchGpuSafety, type ServerFault, type GpuSample } from './gpu-safety'
import { MEMORY_PRESSURE_BLOCKED, MEMORY_RECOVERY_NOT_READY } from '../gpu-launch-errors'
import { checkServingResponse } from './serving-check'
import { runtimeErrorDetail } from './managed-python'

let lastServerLog: string[] = []
let startupFailure = ''
let memoryError = ''
let activeCtxSize = 0
let activeDiskBacked = false
export function isDiskBacked(): boolean { return activeDiskBacked }
let servingValidated = false
const SERVER_LOG_FILE = path.join(dataDir(), 'server-debug.log')

const LLAMA_HOST = '127.0.0.1'
const LLAMA_PORT = 7863
const GITHUB_RELEASE_API = 'https://api.github.com/repos/ggml-org/llama.cpp/releases/latest'

export function llamaApiUrl(): string {
  return `http://${LLAMA_HOST}:${LLAMA_PORT}`
}

let serverProcess: ChildProcess | null = null

// A failed GPU launch is stopped, recorded and never retried automatically.
const intentionalStops = new WeakSet<ChildProcess>()
const stopMonitors = new WeakMap<ChildProcess, () => void>()
let failedLaunches: FailedLaunches | null = null
function failures(): FailedLaunches {
  return failedLaunches ??= new FailedLaunches(path.join(dataDir(), 'failed-launches.json'))
}
function terminateOwned(child: ChildProcess): void {
  intentionalStops.add(child)
  stopMonitors.get(child)?.()
  if (child.exitCode !== null || child.signalCode !== null) return
  child.kill('SIGTERM')
  const timer = setTimeout(() => {
    // Capture this exact child: a delayed kill must never hit a newer server.
    if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL')
  }, 3000)
  timer.unref()
  child.once('exit', () => clearTimeout(timer))
}

function binDir(): string {
  return path.join(dataDir(), 'llama-bin')
}

function variantFile(): string {
  return path.join(binDir(), '.variant')
}

function tagFile(): string {
  return path.join(binDir(), '.release-tag')
}

function getInstalledVariant(): string | null {
  const active = readActiveInstall(binDir())
  if (active) return active.variant
  try { return fs.readFileSync(variantFile(), 'utf-8').trim() } catch { return null }
}


function backendOf(variant: string | null): 'cuda' | 'vulkan' | 'metal' | 'cpu' {
  const v = (variant || '').toLowerCase()
  if (v === 'macos-arm64') return 'metal'
  if (v.includes('cuda')) return 'cuda'
  if (v.includes('vulkan')) return 'vulkan'
  return 'cpu'
}

function hasQwen4Fit(help: string): boolean {
  return ['--fit-target', '--fit-ctx', '--n-gpu-layers', '--load-mode', '--lazy-mode'].every(flag => help.includes(flag))
}

// Probe the installed binary once, asynchronously. A new staged install has
// a different path. Failed probes are retried on the next catalog refresh.
let fitProbe: {bin: string; result: Promise<boolean>} | undefined
export async function qwen4PagingStatus(resources: SystemResources): Promise<PagingStatus> {
  const bin = findServerBin()
  if (!bin) return 'pending'
  const backend = backendOf(getInstalledVariant())
  if (backend !== 'cuda') return backend
  if (!resources.cudaAvailable || !resources.gpus.length || resources.gpus.some(g => g.backend === 'vulkan')) return 'no-device'
  if (fitProbe?.bin !== bin) {
    const result = new Promise<boolean>(resolve => {
      execFile(bin, ['--help'], {encoding:'utf8', windowsHide:true, timeout:15000, maxBuffer:4*1024*1024},
        (error, help) => resolve(!error && hasQwen4Fit(help)))
    })
    fitProbe = {bin, result}
  }
  const probe = fitProbe
  if (await probe.result) return 'ready'
  if (probe === fitProbe) fitProbe = undefined
  return 'unsupported'
}

/** A CPU-only llama.cpp build (win-cpu-*, ubuntu-x64 without vulkan, etc). */
function isCpuVariant(variant: string | null): boolean {
  return backendOf(variant) === 'cpu'
}

/** Release tag (e.g. "b4321") of the currently installed llama.cpp build, if known. */
export function getInstalledTag(): string | null {
  const active = readActiveInstall(binDir())
  if (active) return active.tag
  try { return fs.readFileSync(tagFile(), 'utf-8').trim() || null } catch { return null }
}


/** Installed variant + release tag + backend info, for display in Settings. */
export async function getInstalledInfo(): Promise<{
  variant: string | null
  tag: string | null
  installed: boolean
  backend: 'cuda' | 'vulkan' | 'metal' | 'cpu'
  cpuFallbackDespiteGpu: boolean
}> {
  const variant = getInstalledVariant()
  const backend = backendOf(variant)
  let gpuPresent = false
  try {
    const res = backend === 'cpu' ? await detectAsync() : null
    gpuPresent = Boolean(res && (res.gpus.length > 0 || res.hasAmdGpu || !!res.hasNvidiaGpu))
  } catch {}
  return {
    variant,
    tag: getInstalledTag(),
    installed: findServerBin() !== null,
    backend,
    // True when a GPU exists but only the CPU build is installed → generation runs on CPU.
    cpuFallbackDespiteGpu: backend === 'cpu' && gpuPresent,
  }
}

/** Latest available llama.cpp release tag on GitHub (null if the check fails). */
export async function getLatestReleaseTag(): Promise<string | null> {
  try { return (await getLatestRelease()).tag || null } catch { return null }
}

function serverBinName(): string {
  return process.platform === 'win32' ? 'llama-server.exe' : 'llama-server'
}

function findServerBin(): string | null {
  const dir = binDir()
  if (!fs.existsSync(dir)) return null

  const selected = findInstalledServer(dir, serverBinName())
  if (selected || readActiveInstall(dir)) return selected

  // system-installed fallback
  try {
    const which = execSync(
      process.platform === 'win32' ? 'where llama-server' : 'which llama-server',
      { encoding: 'utf-8', timeout: 5000 },
    ).trim().split('\n')[0]
    if (which) return which
  } catch {}

  return null
}

export function getServerBinaryPath(): string | null { return findServerBin() }
export function getServerProcessId(): number | null { return isRunning() ? serverProcess?.pid ?? null : null }

export function isReady(): boolean {
  return findServerBin() !== null
}

export function isRunning(): boolean {
  if (!serverProcess) return false
  return serverProcess.exitCode === null
}

// ---------------------------------------------------------------------------
// GitHub release helpers
// ---------------------------------------------------------------------------

function fetchJson(url: string): Promise<any> {
  return new Promise((resolve, reject) => {
    const doGet = (u: string) => {
      const mod = u.startsWith('https') ? https : require('http')
      const req = mod.get(u, { headers: { 'User-Agent': 'one-click-agent/0.1', Accept: 'application/json' } }, (res: any) => {
        if (res.statusCode >= 300 && res.statusCode < 400 && res.headers.location) {
          res.resume()
          doGet(new URL(res.headers.location, u).href)
          return
        }
        let data = ''
        res.on('data', (c: string) => (data += c))
        res.on('end', () => { try { resolve(JSON.parse(data)) } catch (e) { reject(e) } })
        res.on('error', reject)
      }).on('error', reject)
      req.setTimeout(60000, () => req.destroy(new Error('GitHub timeout: 60s')))
    }
    doGet(url)
  })
}

async function getLatestRelease(): Promise<{ tag: string; assets: ReleaseAsset[] }> {
  let body = await fetchJson(GITHUB_RELEASE_API)
  // Semantic releases can be marker-only (nightly-tag.txt) with no binaries.
  if (!hasBinaryAssets(body)) {
    const releases = await fetchJson('https://api.github.com/repos/ggml-org/llama.cpp/releases?per_page=30')
    body = Array.isArray(releases) ? releases.find((r: any) => !r.draft && hasBinaryAssets(r)) : null
    if (!body) throw new Error('В последних релизах llama.cpp нет бинарных сборок.')
  }
  return {
    tag: body.tag_name,
    assets: (body.assets ?? []).map((a: any) => ({
      name: a.name,
      browser_download_url: a.browser_download_url,
      size: a.size,
      digest: a.digest,
    })),
  }
}

function matchCudartAsset(assets: ReleaseAsset[], variant: string): ReleaseAsset | null {
  return resolveAsset(assets, variant, 'cudart')?.asset ?? null
}

// ---------------------------------------------------------------------------
// Download with progress
// ---------------------------------------------------------------------------

function downloadFile(
  asset: ReleaseAsset, dest: string, win: BrowserWindow, label: string,
): Promise<void> {
  return new Promise((resolve, reject) => {
    const tmp = dest + '.part'
    const doGet = (u: string) => {
      const req = https.get(u, { headers: { 'User-Agent': 'one-click-agent/0.1' } }, (res) => {
        if (res.statusCode && res.statusCode >= 300 && res.statusCode < 400 && res.headers.location) {
          res.resume()
          doGet(new URL(res.headers.location, u).href)
          return
        }
        if (res.statusCode !== 200) {
          reject(new Error(`HTTP ${res.statusCode} при скачивании ${label}`))
          return
        }
        const total = parseInt(res.headers['content-length'] ?? '0', 10)
        const totalMb = Math.round(total / (1024 * 1024))
        let downloaded = 0
        let lastEmit = 0

        const hash = createHash('sha256')
        res.on('data', (chunk: Buffer) => {
          hash.update(chunk)
          downloaded += chunk.length
          const now = Date.now()
          if (now - lastEmit > 400) {
            const dm = Math.round(downloaded / (1024 * 1024))
            const pct = total > 0 ? (downloaded / total) * 100 : 0
            emitBuild(win, `${label}: ${dm}/${totalMb} МБ (${pct.toFixed(1)}%)`)
            lastEmit = now
          }
        })
        pipeline(res, fs.createWriteStream(tmp)).then(() => {
          if (!res.complete || downloaded !== asset.size) throw new Error('Неполный архив ' + asset.name)
          if (asset.digest?.startsWith('sha256:') && asset.digest !== 'sha256:' + hash.digest('hex')) {
            throw new Error('SHA-256 не совпадает: ' + asset.name)
          }
          replaceFileSync(tmp, dest)
          resolve()
        }).catch(reject)
      }).on('error', reject)
      req.setTimeout(60000, () => req.destroy(new Error('GitHub timeout: 60s')))
    }
    doGet(asset.browser_download_url)
  })
}

// ---------------------------------------------------------------------------
// Extract archive
// ---------------------------------------------------------------------------

export async function extractArchive(archivePath: string, destDir: string): Promise<void> {
  fs.mkdirSync(destDir, { recursive: true })
  if (archivePath.endsWith('.tar.gz') || archivePath.endsWith('.tgz')) {
    execFileSync('tar', ['xzf', archivePath, '-C', destDir], { timeout: 120000 })
  } else if (archivePath.endsWith('.zip')) {
    if (process.platform !== 'win32') {
      execFileSync('unzip', ['-o', archivePath, '-d', destDir], { timeout: 120000 })
      return
    }
    // No PowerShell dependency or shell interpolation of the Windows profile path.
    const zip = await JSZip.loadAsync(await fs.promises.readFile(archivePath))
    for (const entry of Object.values(zip.files)) {
      if (entry.dir) continue
      const name = entry.unsafeOriginalName ?? entry.name
      if (name !== entry.name || /[:\\]/.test(name) || name.split('/').some(s => !s || s === '.' || s === '..')) {
        throw new Error('Invalid llama.cpp archive path')
      }
      const target = path.join(destDir, name)
      await fs.promises.mkdir(path.dirname(target), {recursive:true})
      await pipeline(entry.nodeStream(), fs.createWriteStream(target))
    }
  } else throw new Error('Unknown llama.cpp archive format')
}

// ---------------------------------------------------------------------------
// Verify binary works
// ---------------------------------------------------------------------------

export function verifyBinary(binPath: string, variant = '', onFailure?: (detail: string) => void): boolean {
  try {
    execFileSync(binPath, ['--version'], { timeout: 30000, windowsHide:true, encoding: 'utf-8' })
    const deviceKind = variant.includes('cuda') ? 'CUDA' : variant.includes('vulkan') ? 'Vulkan' : null
    if (deviceKind) {
      const devices = execFileSync(binPath, ['--list-devices'], { timeout: 30000, windowsHide:true, encoding: 'utf-8', maxBuffer: 1024 * 1024 })
      if (!new RegExp(`^\\s*${deviceKind}\\d+\\s*:`, 'im').test(devices)) throw new Error(`${deviceKind} devices not found in --list-devices`)
    }
    return true
  } catch (error) {
    const detail = runtimeErrorDetail(error).slice(0, 500)
    onFailure?.(detail)
    appendServerDebug(`[install-check] ${variant}: ${detail}`)
    return false
  }
}

// ---------------------------------------------------------------------------
// IPC emit
// ---------------------------------------------------------------------------

function emitBuild(win: BrowserWindow, msg: string) {
  // Progress can arrive from async streams after the user closes the window; guard against a
  // destroyed BrowserWindow/webContents so a late send never crashes the main process.
  if (!win || win.isDestroyed() || win.webContents.isDestroyed()) return
  try { win.webContents.send('build-status', msg) } catch {}
}

// ---------------------------------------------------------------------------
// ensureBinary: download pre-built binary from GitHub Releases
// ---------------------------------------------------------------------------

export async function ensureBinary(win: BrowserWindow): Promise<string> {
  const existing = findServerBin()
  const installedVariant = getInstalledVariant()
  if (existing && installedVariant) {
    emitBuild(win, `llama-server уже установлен (${installedVariant}${getInstalledTag() ? ` ${getInstalledTag()}` : ''})`)
    return existing
  }
  return downloadAndInstallLatest(win)
}

/**
 * Download/extract/verify in staging, then atomically select the new installation.
 * Failed downloads and verification leave the previous binary and metadata intact.
 */
async function downloadAndInstallLatest(win: BrowserWindow, cudaOnly = false): Promise<string> {
  if (cudaOnly && process.platform !== 'win32') throw new Error('Windows CUDA installation requires Windows')
  const res = await detectAsync()
  const selection = pickBinaryVariant(res,cudaOnly)

  emitBuild(win, `Система: ${res.platform}/${res.arch}` +
    (res.cudaVersion ? `, CUDA ${res.cudaVersion}` : '') +
    (res.hasAmdGpu ? ', AMD GPU' : '') +
    (res.gpus.length > 0 ? `, ${res.gpus.map((g) => g.name).join(', ')}` : ', без GPU'))

  emitBuild(win, 'Запрос последнего релиза llama.cpp…')
  const release = await getLatestRelease()
  emitBuild(win, `Релиз: ${release.tag}`)

  const variants = [selection.primary, ...selection.fallbacks]
  const errors: string[] = []

  for (const variantToken of variants) {
    const resolved = resolveAsset(release.assets, variantToken)
    if (!resolved) {
      errors.push(`Бинарник '${variantToken}' не найден`)
      emitBuild(win, errors[errors.length - 1])
      continue
    }
    const { asset, variant } = resolved

    const sizeMb = Math.round(asset.size / (1024 * 1024))
    emitBuild(win, `Скачивание ${variant} (${sizeMb} МБ)…`)

    const root = binDir()
    fs.mkdirSync(root, { recursive: true })
    // Extract and verify in isolation; a failed upgrade must preserve the active backend.
    const dir = fs.mkdtempSync(path.join(root, '.staging-'))
    const archivePath = path.join(dir, asset.name)

    try {
      await downloadFile(asset, archivePath, win, variant)
    } catch (e: any) {
      errors.push(`Ошибка скачивания ${variant}: ${e.message}`)
      emitBuild(win, errors[errors.length - 1])
      fs.rmSync(dir, { recursive: true, force: true })
      continue
    }

    emitBuild(win, 'Распаковка…')
    try {
      await extractArchive(archivePath, dir)
    } catch (e: any) {
      errors.push(`Ошибка распаковки: ${e.message}`)
      emitBuild(win, errors[errors.length - 1])
      fs.rmSync(dir, { recursive: true, force: true })
      continue
    }

    // On Windows+CUDA, also download the matching cudart DLLs. Do this for whichever CUDA variant
    // we're currently attempting (not just the primary) — otherwise a fallback CUDA build would
    // fail verification for lack of its runtime and cascade all the way down to the CPU build.
    if (selection.needsCudart && variant.includes('cuda')) {
      const cudart = matchCudartAsset(release.assets, variant)
      if (cudart) {
        emitBuild(win, 'Скачивание CUDA runtime…')
        const cudartPath = path.join(dir, cudart.name)
        try {
          await downloadFile(cudart, cudartPath, win, 'cudart')
          await extractArchive(cudartPath, dir)
          try { fs.unlinkSync(cudartPath) } catch {}
        } catch (e: any) {
          errors.push(`${variant} CUDA runtime: ${e.message}`)
          emitBuild(win, errors[errors.length - 1])
        }
      }
    }

    try { fs.unlinkSync(archivePath) } catch {}

    const bin = findExtractedServer(dir, serverBinName())
    if (!bin) {
      errors.push(`llama-server не найден после распаковки ${variant}`)
      emitBuild(win, errors[errors.length - 1])
      fs.rmSync(dir, { recursive: true, force: true })
      continue
    }

    if (process.platform !== 'win32') {
      try { fs.chmodSync(bin, 0o755) } catch {}
    }

    let failure = ''
    if (verifyBinary(bin, variant, detail => { failure = detail })) {
      const relativeBin = path.relative(dir, bin)
      const installed = path.join(root, `install-${release.tag}-${variant}-${path.basename(dir)}`)
      fs.renameSync(dir, installed)
      const installedBin = path.join(installed, relativeBin)
      if(errors.length)appendServerDebug('[install-fallback] ' + errors.join(' | '))
      activateInstall(root, { binary: path.relative(root, installedBin), tag: release.tag, variant })
      emitBuild(win, `llama-server (${variant} ${release.tag}) готов!`)
      // If we landed on the CPU build even though a GPU is present, the CUDA/Vulkan builds all
      // failed to verify (missing runtime, incompatible driver, etc). Generation will run on the
      // CPU and be slow — make that explicit instead of failing silently (which is exactly what
      // the user hit: GPU detected, but win-cpu-x64 installed with no warning).
      const gpuPresent = res.gpus.length > 0 || res.hasAmdGpu || !!res.hasNvidiaGpu
      if (isCpuVariant(variant) && gpuPresent) {
        const gpuNames = res.gpus.map((g) => g.name).join(', ') || (res.hasAmdGpu ? 'AMD GPU' : 'GPU')
        emitBuild(win, `⚠️ Установлена CPU-сборка llama-server, хотя обнаружен ${gpuNames}. ` +
          `GPU-сборки (CUDA/Vulkan) не запустились — генерация пойдёт на CPU и будет медленной. ` +
          `Проверьте драйвер NVIDIA/CUDA (или Vulkan runtime) и переустановите llama.cpp в настройках.`)
      }
      return installedBin
    }

    errors.push(`${variant}: ${failure}`)
    emitBuild(win, errors[errors.length - 1])
    try { fs.rmSync(dir, { recursive: true, force: true }) } catch {}
  }

  throw new Error('Не удалось установить llama-server.\n' + errors.join('\n'))
}

/**
 * Force-update llama.cpp to the newest GitHub release (even if one is already installed).
 * Returns the previous/new release tags and whether the tag actually changed. The caller
 * (main.ts) is responsible for restarting the server afterwards.
 */
export async function updateBinary(win: BrowserWindow, cudaOnly = false): Promise<{ previousTag: string | null; tag: string | null; variant?: string | null; updated: boolean }> {
  const previousTag = getInstalledTag()
  emitBuild(win, previousTag ? `Текущая версия llama.cpp: ${previousTag}. Проверяю обновления…` : 'Проверяю последнюю версию llama.cpp…')
  await downloadAndInstallLatest(win, cudaOnly)
  const tag = getInstalledTag()
  const updated = Boolean(tag && tag !== previousTag)
  emitBuild(win, updated ? `Обновлено: ${previousTag ?? '—'} → ${tag}` : `Уже последняя версия (${tag ?? '—'}) — переустановлено.`)
  return { previousTag, tag, updated, variant: getInstalledVariant() }
}

// ---------------------------------------------------------------------------
// Start / Stop / Health
// ---------------------------------------------------------------------------

export function getServerLog(): string[] {
  return lastServerLog
}

function appendServerDebug(line: string): void {
  try {
    fs.mkdirSync(path.dirname(SERVER_LOG_FILE), { recursive: true })
    fs.appendFileSync(SERVER_LOG_FILE, `[${new Date().toISOString()}] ${line}\n`)
  } catch {}
}

export function getCtxSize(): number {
  return activeCtxSize
}

export function setCtxSize(size: number): void {
  if (size > 0) activeCtxSize = size
}

export async function queryActualCtxSize(): Promise<number | null> {
  try {
    const r = await serviceFetch(`${llamaApiUrl()}/props`, { signal: AbortSignal.timeout(5000) })
    if (!r.ok) return null
    const json = await r.json() as any
    const realCtx = json.default_generation_settings?.n_ctx
    if (realCtx && realCtx > 0) {
      if (realCtx !== activeCtxSize) {
        console.log(`[server-manager] Server actual n_ctx=${realCtx}, was tracking ${activeCtxSize} — correcting`)
        activeCtxSize = realCtx
      }
      return realCtx
    }
    return null
  } catch {
    return null
  }
}

/** Validate launch options without stopping a running server or loading weights. */
export function validateInferenceSettings(cfg: config.AppConfig, quant?: string): { extraFlags: string[]; reserve: number; nativeFit: boolean; ramCacheFlag: boolean; promptCheckpoints: boolean } {
  if (!['auto', 'on', 'off'].includes(cfg.cudaGraphs ?? 'auto')) throw new Error('CUDA graphs: укажите auto, on или off.')
  physicalBatchSize(backendOf(getInstalledVariant()), cfg.inferenceUbatch)
  const bin = findServerBin()
  if (!bin) throw new Error('Сначала установите llama-server.')
  const family = MODEL_VARIANTS.find((v) => v.quant === quant)?.family ?? null
  let help = ''
  if (cfg.speculativeDecoding !== 'off' || cfg.reasoningEffort !== 'default' || family) {
    help = execFileSync(bin, ['--help'], { encoding: 'utf-8', timeout: 15000, maxBuffer: 4 * 1024 * 1024 })
  }
  const extraFlags = inferenceFlags(cfg, help, family)
  let nativeFit = false
  if(family==='qwen3.8-27b' && cfg.speculativeDecoding==='off'){
    nativeFit=['--fit','--fit-target','--fit-ctx','--n-gpu-layers'].every(flag=>help.includes(flag))
    if(nativeFit)extraFlags.push('--fit','on','--fit-target','2048')
  }
  if (family === 'qwen4-35b-a3b') {
    const tag = getInstalledTag()
    // Released Qwen4 uses a new pre-tokenizer, not only the older qwen4exp
    // graph. Upstream PR #33626 is commit/tag b12969; b12900 fails vocabulary.
    if (isKnownUnsupportedQwen4Backend(tag)) {
      throw new Error('Для этой Qwen4 нужен llama.cpp b12969 или новее с tokenizer qwen4. Обновите движок кнопкой в настройках; автоматическая установка не выполняется.')
    }
    if (!help.includes('--override-tensor')) throw new Error('Для Qwen4 нужен актуальный llama.cpp с --override-tensor. Обновите движок в настройках.')
    // Keep the large n-gram table off accelerator memory. Model sizing remains
    // conservative until its exact per-tensor allocation has been measured.
    if (help.includes('--load-mode') && help.includes('--lazy-mode')) {
      extraFlags.push('--load-mode', 'mmap', '--lazy-mode', 'on')
    }
    nativeFit = hasQwen4Fit(help)
    // Modern qwen4exp places lazy PLE tables on the host itself. A manual
    // tensor override makes common_params_fit refuse to fit MoE overflow.
    if (!nativeFit) extraFlags.push('--override-tensor', 'per_layer_token_embd=CPU')
    if (nativeFit) extraFlags.push('--fit', 'on', '--fit-target', '2048')
  }
  let draftWeightMb = 0
  if (cfg.speculativeDecoding === 'dflash2') {
    const draftPath = cfg.speculativeDraftModelPath!.trim()
    const stat = fs.statSync(draftPath)
    if (!stat.isFile()) throw new Error('Draft GGUF должен быть обычным файлом.')
    validateDflashMetadata(readGGUFMetadata(draftPath))
    draftWeightMb = Math.ceil(stat.size / (1024 * 1024))
  }
  // Speculation needs state/compute buffers plus external draft weights when used.
  // Reserve it on every participating GPU;
  // this is conservative on split setups until measured backend allocation is available.
  const reserve = cfg.speculativeDecoding !== 'off' ? 2048 + draftWeightMb : 0
  const promptCheckpoints = (family === 'qwen4-35b-a3b' || family === 'qwen3.8-27b') && cfg.speculativeDecoding === 'off' &&
    ['--checkpoint-min-step','--ctx-checkpoints'].every(flag=>help.includes(flag))
  return { extraFlags, reserve, nativeFit, ramCacheFlag: help.includes('--cache-ram'), promptCheckpoints }
}

export function start(
  modelPath: string, win?: BrowserWindow, args?: ServerLaunchArgs,
  quant?: string, userCtxSize?: number | null,
  manualRecoverySamples?: GpuSample[],
  detectedResources?: ReturnType<typeof detect>,
): void {
  if (isRunning()) throw new Error('Server already running')

  const bin = findServerBin()
  if (!bin) throw new Error('llama-server not found — run ensureBinary first')

  const cfg = config.load()
  const detected = detectedResources ?? detect(bin)
  const effectiveResources = applyGpuPreferences(detected, cfg.gpuMode, cfg.gpuIndex)
  const selectedGpu = effectiveResources.gpus[0] ?? null
  const { extraFlags, reserve, nativeFit, ramCacheFlag, promptCheckpoints } = validateInferenceSettings(cfg, quant)
  const budgetResources = { ...effectiveResources,
    ramAvailableMb: Math.max(0, effectiveResources.ramAvailableMb - reserve),
    gpus: effectiveResources.gpus.map((gpu) => ({ ...gpu, vramFreeMb: Math.max(0, gpu.vramFreeMb - reserve) })),
  }
  const la = { ...(args ?? computeOptimalArgs(budgetResources, quant, userCtxSize, true)) }
  const nativeGpuFit=nativeFit && !args && effectiveResources.gpus.length>0
  // SSD paging on 16 GB laptops needs to relieve host pressure. The optional
  // 6.25 GiB cap is only for users deliberately sharing a larger machine.
  const variant = getInstalledVariant()
  const backend = backendOf(variant)
  const canPage = nativeGpuFit && backend === 'cuda' && !effectiveResources.gpus.some(g => g.backend === 'vulkan')
  const compact = canPage && quant === '4-UD-Q3_K_XL' && usesCompactCudaProfile(effectiveResources)
  // The saved preference can outlive an engine switch, hardware change or
  // interrupted setup. Resolve it here too: auto-start and update bypass the UI.
  const requestedSaving = !args && cfg.qwen4SaveVram === true &&
    MODEL_VARIANTS.some(v => v.quant === quant && v.family === 'qwen4-35b-a3b')
  const knownFree = budgetResources.gpus.every(g => {
    const free = Math.min(g.vramFreeMb, g.vramTotalMb)
    return Number.isFinite(free) && free > 0
  })
  const saveVram = requestedSaving && !compact && canPage && knownFree
  if (requestedSaving && !saveVram) {
    if (!compact) {
      const warning = cfg.appLanguage === 'en'
        ? 'SSD memory saving is unavailable. Using automatic placement without the VRAM cap.'
        : 'Экономия видеопамяти через SSD недоступна. Запускаем с автоматическим размещением без лимита видеопамяти.'
      appendServerDebug(`[SSD] ${warning} backend=${backend}, devices=${effectiveResources.gpus.length}, lazyFit=${nativeFit}, freeKnown=${knownFree}`)
      if (win) emitBuild(win, warning)
    }
    try { config.save({qwen4SaveVram:false}) }
    catch (error) { appendServerDebug(`[SSD] Could not reset stale preference: ${error}`) }
  }
  const diskBacked = (compact || saveVram || la.diskBacked) && canPage
  const freeMb = selectedGpu ? Math.min(...budgetResources.gpus.map(g=>Math.min(g.vramFreeMb,g.vramTotalMb))) : 0
  const compactTarget = compact && cfg.speculativeDecoding === 'off'
  // On 8 GiB cards a 1.5 GiB margin pushes too many experts out of VRAM
  // when desktop apps already use 1–2 GiB. Fit against the live free value.
  const smallLaptop = compactTarget && selectedGpu && selectedGpu.vramTotalMb <= 8192 &&
    freeMb >= 6144 && budgetResources.ramAvailableMb >= 4096 && la.ctxSize <= 131072 &&
    cfg.inferenceUbatch == null
  const displayMargin = smallLaptop ? 768 : 1536
  const diskBatch = smallLaptop ? 512 : diskMicrobatch(compactTarget, freeMb, budgetResources.ramAvailableMb, la.ctxSize)
  // Restore hybrid state before changing tool suffixes, even on short
  // turns. Keep explicit launch profiles and unsupported builds untouched.
  if (!args && promptCheckpoints) extraFlags.push('--checkpoint-min-step', '1024', '--ctx-checkpoints', '8')
  if (diskBacked) {
    // --fit-target is free memory to leave on EACH device, not a usage cap.
    // Share one 6400 MiB budget across cards. Retain the display margin.
    const perDevice = Math.floor(6400 / budgetResources.gpus.length)
    const margins = saveVram ? budgetResources.gpus.map(g => {
      const free = Math.min(g.vramFreeMb,g.vramTotalMb)
      return Math.max(1536, Math.ceil(free - perDevice))
    }) : [displayMargin]
    extraFlags[extraFlags.indexOf('--fit-target') + 1] = margins.join(',')
    // Keep active slot KV reuse, leave host RAM for the mapped GGUF pages.
    if (ramCacheFlag) extraFlags.push('--cache-ram', '0')
    la.flashAttn = true
    la.cacheTypeK = la.cacheTypeV = 'q8_0'
  } else if (la.diskBacked && !args && userCtxSize == null) {
    la.ctxSize = Math.min(16384, la.ctxSize)
  }
  const usingGpu=la.nGpuLayers>0 || nativeGpuFit
  if (!args && userCtxSize == null && backendOf(getInstalledVariant()) === 'vulkan'
      && effectiveResources.gpus.some(g => /nvidia|geforce|quadro|tesla/i.test(g.name))) {
    la.ctxSize = Math.min(la.ctxSize, 131072)
  }
  assertStableGpuLaunch(backendOf(getInstalledVariant()), effectiveResources.gpus.some(g => /nvidia|geforce|quadro|tesla/i.test(g.name)), la.ctxSize, usingGpu ? Math.max(1,la.nGpuLayers) : 0)
  activeCtxSize = la.ctxSize
  activeDiskBacked = Boolean(diskBacked)
  // Loud warning if we're about to run on a CPU-only build while a GPU is present: `--n-gpu-layers`
  // is silently ignored by CPU builds, so the app would otherwise look like it's using the GPU
  // (GPU selected in UI, layers=999) while actually running on CPU at a few tok/s.
  if (isCpuVariant(getInstalledVariant()) && (detected.gpus.length > 0 || detected.hasAmdGpu)) {
    const names = detected.gpus.map((g) => g.name).join(', ') || 'GPU'
    const warn = `⚠️ llama-server — CPU-сборка, но обнаружен ${names}. Работа пойдёт на CPU (медленно). Переустановите llama.cpp в настройках после проверки драйвера GPU.`
    appendServerDebug(`[warn] ${warn}`)
    if (win) emitBuild(win, warn)
  }
  const cmdArgs = [
    '--model', modelPath,
    '--host', LLAMA_HOST,
    '--port', String(LLAMA_PORT),
    '--jinja',
    '--n-gpu-layers', nativeFit && !args && effectiveResources.gpus.length>0 ? 'auto' : String(la.nGpuLayers),
    '--ctx-size', String(la.ctxSize),
    '--threads', String(la.threads),
    '--cache-type-k', la.cacheTypeK,
    '--cache-type-v', la.cacheTypeV,
  ]
  // Establish the server's default reasoning budget. Auxiliary requests additionally
  // use reasoning_effort=none so screening/summaries need not inherit full thinking.
  // Template/API behavior varies by build: validate both regimes in live smoke tests.
  cmdArgs.push('--reasoning-budget', cfg.generationMode === 'instruct' ? '0' : '-1')
  // Single slot. This is a single-user desktop agent whose turns are strictly SEQUENTIAL, and the
  // whole workflow leans hard on KV prefix reuse (stable system+history prefix + `cache_prompt`).
  // llama.cpp defaults to 4 slots here; with 4 slots the agent's turns and the (also sequential)
  // screening calls land on DIFFERENT slots and evict each other's KV, so the growing conversation
  // is re-prefilled from scratch (observed prompt-eval of 40–150s for 24k–65k tokens every turn).
  // One slot keeps the conversation KV resident across turns → only new tokens are prefilled.
  cmdArgs.push('--parallel', '1', ...extraFlags)
  // Minute fluctuations in free memory must not erase a learned profile
  // or bypass the safety record for an otherwise identical launch.
  const profileArgs = () => saveVram
    ? cmdArgs.map((arg,i) => cmdArgs[i-1] === '--fit-target' ? 'save-vram-6400' : arg)
    : cmdArgs
  const batch = physicalBatchSize(backend, cfg.inferenceUbatch ?? (diskBacked ? diskBatch : null), freeMb)
  const tuneGpu = usingGpu && selectedGpu && backend !== 'cpu'
  const plan: TuningPlan = tuneGpu
    ? {parameter:'batch', initial:batch, disk:Boolean(diskBacked)}
    : {parameter:'threads', initial:la.threads, disk:false}
  let calibration: ReturnType<typeof inferenceCalibration> | undefined
  if (!args && cfg.inferenceUbatch == null && cfg.speculativeDecoding === 'off' &&
      MODEL_VARIANTS.some(v => v.quant === quant) && (tuneGpu || la.threads > 1)) {
    const key = launchFingerprint(bin,profileArgs(),JSON.stringify({
      version:2,quant,tag:getInstalledTag(),variant,plan,graphs:cfg.cudaGraphs,
      devices:effectiveResources.gpus.map(g=>[g.name,g.index,g.vramTotalMb,g.backend]),
      split:la.tensorSplit,flash:la.flashAttn,platform:process.platform,arch:process.arch,
      cpu:effectiveResources.cpuModel,ram:effectiveResources.ramTotalMb,cuda:effectiveResources.cudaVersion,
      freeGpuGiB:Math.floor(freeMb/1024),freeRamTier:Math.floor(budgetResources.ramAvailableMb/4096),
    }))
    calibration = inferenceCalibration(dataDir(),key,plan)
    if (!tuneGpu) cmdArgs[cmdArgs.indexOf('--threads')+1] = String(calibration.value)
  }
  if (usingGpu) {
    const ubatch = tuneGpu && calibration ? calibration.value : batch
    cmdArgs.push('--batch-size', '2048', '--ubatch-size', String(ubatch))
  }
  // Keep the backend's mmap/page-cache policy. Locking the entire model also
  // pins host copies of GPU weights and prevents reclaim under RAM pressure.
  // An explicit tensor split disables native fitting. Let it use actual free
  // memory per device instead of freezing our rounded aggregate estimate.
  if (la.tensorSplit && !(nativeFit && !args)) cmdArgs.push('--tensor-split', la.tensorSplit)
  if (la.flashAttn) cmdArgs.push('--flash-attn', 'on')

  lastServerLog = []
  startupFailure = ''
  memoryError = ''
  appendServerDebug('--- llama-server start ---')
  if (calibration) appendServerDebug('Auto '+plan.parameter+': '+calibration.value+' ('+calibration.reason+')')
  appendServerDebug(`bin=${bin}`)
  appendServerDebug(`args=${cmdArgs.map((a) => JSON.stringify(a)).join(' ')}`)
  appendServerDebug(`gpuMode=${cfg.gpuMode}, gpuIndex=${cfg.gpuIndex}, detectedGpus=${detected.gpus.map((gpu) => `${gpu.index}:${gpu.name}:${gpu.vramFreeMb}/${gpu.vramTotalMb}MB`).join('; ')}`)
  appendServerDebug(`launch: nGpuLayers=${la.nGpuLayers}, ctx=${la.ctxSize}, threads=${la.threads}, cache=${la.cacheTypeK}/${la.cacheTypeV}, tensorSplit=${la.tensorSplit ?? '-'}, flashAttn=${la.flashAttn}`)
  if (diskBacked) appendServerDebug(`available before launch: RAM ${budgetResources.ramAvailableMb} MiB, GPU ${freeMb} MiB, ubatch ${calibration?.value ?? batch}`)
  if (diskBacked) appendServerDebug('placement: SSD-backed Qwen4, lazy mmap, '+(saveVram?'user target 6400 MiB total':compact?`automatic laptop, ${displayMargin} MiB display margin`:'automatic'))
  if (nativeGpuFit && !diskBacked) appendServerDebug('placement: native tensor-aware GPU fit, fixed requested context, 2048 MiB device margin')
  // CUDA graphs give a meaningful (~5–15%) decode speedup on a single GPU, but can be
  // unstable across multiple GPUs (P2P). Only disable them when we're actually spanning
  // more than one device; keep them ON for the common single-GPU case.
  const singleGpuPinned = cfg.gpuMode === 'single' && !!selectedGpu
  const usingMultiGpu = !singleGpuPinned && effectiveResources.gpus.length > 1
  const disableGraphs = cfg.cudaGraphs === 'off' || ((cfg.cudaGraphs ?? 'auto') === 'auto' && usingMultiGpu)
  if (win) {
    emitBuild(win, `Запуск: ${path.basename(bin)}`)
    emitBuild(win, `CUDA graphs: ${disableGraphs ? 'off' : 'on'} (${cfg.cudaGraphs ?? 'auto'})`)
    if (cfg.gpuMode === 'single' && selectedGpu) {
      emitBuild(win, `GPU mode: single (GPU ${selectedGpu.index}: ${selectedGpu.name})`)
      emitBuild(win, `Visible GPU env: CUDA_VISIBLE_DEVICES=${selectedGpu.index}, GGML_VK_VISIBLE_DEVICES=${selectedGpu.index}`)
    } else if (cfg.gpuMode === 'split' && detected.gpus.length > 1) {
      emitBuild(win, `GPU mode: split (experimental, GPUs: ${detected.gpus.map((gpu) => gpu.index).join(', ')})`)
    }
    emitBuild(win, `GPU layers: ${la.nGpuLayers}, ctx: ${la.ctxSize}, threads: ${la.threads}` +
      `, kv-cache: ${la.cacheTypeK}` +
      (la.tensorSplit ? `, tensor-split: ${la.tensorSplit}` : '') +
      (la.flashAttn ? ', flash-attn: on' : ''))
  }

  const spawnEnv: NodeJS.ProcessEnv = { ...process.env }
  // Bound CPU prefix snapshots explicitly; keep normal in-slot prompt/KV reuse.
  spawnEnv.LLAMA_ARG_CACHE_RAM = diskBacked ? '0' : String(hostPromptCacheMb(budgetResources.ramAvailableMb, la.ctxSize))
  appendServerDebug(`host prompt cache: ${spawnEnv.LLAMA_ARG_CACHE_RAM} MiB`)
  if (disableGraphs) spawnEnv.GGML_CUDA_DISABLE_GRAPHS = '1'
  else delete spawnEnv.GGML_CUDA_DISABLE_GRAPHS
  if (cfg.gpuMode === 'single' && selectedGpu) {
    spawnEnv.CUDA_VISIBLE_DEVICES = String(selectedGpu.index)
    spawnEnv.GGML_VK_VISIBLE_DEVICES = String(selectedGpu.index)
  } else {
    delete spawnEnv.CUDA_VISIBLE_DEVICES
    delete spawnEnv.GGML_VK_VISIBLE_DEVICES
  }
  appendServerDebug(`env: CUDA_VISIBLE_DEVICES=${spawnEnv.CUDA_VISIBLE_DEVICES ?? '-'}, GGML_VK_VISIBLE_DEVICES=${spawnEnv.GGML_VK_VISIBLE_DEVICES ?? '-'}, GGML_CUDA_DISABLE_GRAPHS=${spawnEnv.GGML_CUDA_DISABLE_GRAPHS ?? '-'}`)
  const fingerprint = launchFingerprint(bin, profileArgs(), JSON.stringify({
    variant: getInstalledVariant(), devices: effectiveResources.gpus.map(g => g.index),
    cuda: spawnEnv.CUDA_VISIBLE_DEVICES, vulkan: spawnEnv.GGML_VK_VISIBLE_DEVICES,
    graphs: spawnEnv.GGML_CUDA_DISABLE_GRAPHS,
  }))
  const recovered = failures().assertAllowed(fingerprint, manualRecoverySamples ? {
    indices: effectiveResources.gpus.filter(g => /nvidia|geforce|quadro|tesla/i.test(g.name)).map(g => g.index),
    samples: manualRecoverySamples,
  } : undefined)
  if (recovered) appendServerDebug(`[manual-memory-recovery] Fresh telemetry checked; user authorized a single retry for ${fingerprint}`)
  const child = spawn(bin, cmdArgs, { stdio: ['ignore', 'pipe', 'pipe'], detached: false, env: spawnEnv })
  serverProcess = child
  servingValidated = false
  let faulted = false
  const fail = (kind: ServerFault, reason: string) => {
    if (faulted || intentionalStops.has(child)) return
    faulted = true
    if (serverProcess === child) {
      startupFailure = reason
      if (kind === 'out_of_memory') {
        const video = /cuda|outofdevicememory|out_of_device_memory|out of device memory/i.test(reason)
        memoryError = cfg.appLanguage === 'en'
          ? (video ? 'Not enough GPU memory to load the model.' : 'Not enough memory to load the model.')
          : (video ? 'Недостаточно видеопамяти для загрузки модели.' : 'Недостаточно памяти для загрузки модели.')
      }
    }
    appendServerDebug(`[safety-stop] ${kind}: ${reason}; automatic restart disabled`)
    try { failures().record(fingerprint, kind, reason) }
    catch (err) { appendServerDebug(`[safety-stop] Cannot persist failure: ${err}`) }
    if (win) emitBuild(win, `Сервер остановлен: ${kind}: ${reason}. Автоповтор отключён. Уменьшите контекст/нагрузку или смените backend/GPU.`)
    terminateOwned(child)
  }
  const handleLine = (line: string) => {
    if (!line) return
    calibration?.observe(line)
    lastServerLog.push(line)
    if (lastServerLog.length > 200) lastServerLog.shift()
    appendServerDebug(`[server] ${line}`)
    if (win) emitBuild(win, `[server] ${line}`)
    const kind = classifyGpuFault(line)
    if (kind) fail(kind, line)
  }
  const attachOutput = (stream: NodeJS.ReadableStream | null) => {
    let pending = ''
    stream?.on('data', (data: Buffer) => {
      pending += data.toString()
      const lines = pending.split(/\r?\n/); pending = lines.pop() ?? ''
      for (const line of lines) handleLine(line)
      // Also stop on an error that has not yet been followed by a newline.
      const kind = classifyGpuFault(pending)
      if (kind && kind !== 'backend_error') fail(kind, pending)
      if (pending.length > 65536) { handleLine(pending); pending = '' }
    })
    stream?.on('end', () => { if (pending) handleLine(pending) })
  }
  attachOutput(child.stdout)
  attachOutput(child.stderr)
  if (usingGpu && effectiveResources.gpus.some(g => /nvidia|geforce|quadro|tesla/i.test(g.name))) {
    const stopMonitor = watchGpuSafety({
      stopOnMemoryPressure: false,
      stopOnTelemetryError: false,
      onTelemetryError: reason => appendServerDebug(`[gpu-telemetry-unavailable] ${reason}`),
      indices: effectiveResources.gpus.filter(g => /nvidia|geforce|quadro|tesla/i.test(g.name)).map(g => g.index),
      onSample: sample => {
        appendGpuTelemetry(path.join(dataDir(), 'gpu-telemetry.jsonl'), sample)
      },
      onFault: fail,
    })
    stopMonitors.set(child, stopMonitor)
  }
  child.once('error', err => {
    fail('process_exit', err.message)
    // Failed spawn emits error and close, without exit.
    if (!child.pid && serverProcess === child) serverProcess = null
  })
  child.on('exit', (code, signal) => {
    stopMonitors.get(child)?.()
    appendServerDebug(`[exit] code=${code ?? 'null'} signal=${signal ?? 'null'}`)
    if (!intentionalStops.has(child) && (signal !== null || code !== 0)) {
      // SIGKILL can come from OOM killer or an external action; it is not proof of GPU loss.
      const status = code == null ? signal : String(code) + ' (0x' + (code >>> 0).toString(16) + ')'
      fail('process_exit', 'exit ' + status)
    }
    if (!faulted && (code === 0 || intentionalStops.has(child))) calibration?.finish()
    if (serverProcess === child) { serverProcess = null;servingValidated=false }
  })
}

export async function startAsync(modelPath: string, win?: BrowserWindow, quant?: string, userCtxSize?: number | null): Promise<void> {
  const resources = await detectAsync(findServerBin())
  start(modelPath, win, undefined, quant, userCtxSize, undefined, resources)
}

/** An explicit Start retries memory failures once after checking current health.
 * It does not clear device-loss failures or schedule automatic restarts. */
export async function startFromUser(
  modelPath: string, win?: BrowserWindow, quant?: string, userCtxSize?: number | null,
): Promise<void> {
  const resources = await detectAsync(findServerBin())
  try { start(modelPath, win, undefined, quant, userCtxSize, undefined, resources); return }
  catch (error) {
    if (!String((error as Error)?.message ?? error).includes(MEMORY_PRESSURE_BLOCKED)) throw error
  }
  // The user's existing Start/Restart action rechecks a stale pressure stop.
  // No process was spawned above; at most one actual launch happens here.
  let samples: GpuSample[]
  try {
    const cfg=config.load(),res=applyGpuPreferences(resources,cfg.gpuMode,cfg.gpuIndex)
    samples=res.gpus.some(g=>/nvidia|geforce|quadro|tesla/i.test(g.name)) ? await readGpuSamples() : []
  }
  catch (error) {
    appendServerDebug(`[memory-recovery-denied] ${error}`)
    throw new Error(`${MEMORY_RECOVERY_NOT_READY} ${error}`)
  }
  start(modelPath, win, undefined, quant, userCtxSize, samples, resources)
}

export async function stop(): Promise<void> {
  const child = serverProcess
  if (!child) return
  terminateOwned(child)
  // Retain the process reference until exit, preventing a new launch while it still owns VRAM.
  if (child.exitCode !== null || child.signalCode !== null) return
  await new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => { child.removeListener('exit', done); reject(new Error('llama-server не завершился; повторный запуск запрещён, пока он удерживает GPU.')) }, 5000)
    const done = () => { clearTimeout(timer); resolve() }
    child.once('exit', done)
  })
}

export async function waitReady(timeoutSecs = 300, win?: BrowserWindow): Promise<boolean> {
  const deadline = Date.now() + timeoutSecs * 1000
  let lastReport = 0
  let lastProbe = 'Проверка ещё не выполнена'
  while (Date.now() < deadline) {
    if (!serverProcess || serverProcess.exitCode !== null) {
      if (memoryError) throw new Error(memoryError)
      const code = startupFailure || String(serverProcess?.exitCode ?? 'unknown')
      const tail = lastServerLog.slice(-10).join('\n')
      throw new Error(
        `llama-server остановился при загрузке модели (${code}).\nПоследний вывод:\n${tail}`
      )
    }

    try {
      const r = await serviceFetch(`${llamaApiUrl()}/health`, { signal: AbortSignal.timeout(3000) })
      const body = await r.json() as any
      lastProbe = `HTTP ${r.status}: ${JSON.stringify(body).slice(0,500)}`
      if (r.ok && body.status === 'ok') {
        await queryActualCtxSize()
        return true
      }
      if (body.status === 'loading model' && win) {
        const now = Date.now()
        if (now - lastReport > 3000) {
          const pct = body.progress !== undefined ? ` (${Math.round(body.progress * 100)}%)` : ''
          emitBuild(win, `Загрузка модели в память${pct}…`)
          lastReport = now
        }
      }
    } catch (error) { lastProbe = runtimeErrorDetail(error) }
    await new Promise((r) => setTimeout(r, 1500))
  }
  const tail = lastServerLog.slice(-10).join('\n')
  throw new Error(
    `Не удалось подтвердить готовность сервера за ${timeoutSecs} секунд.\nПроверка ${llamaApiUrl()}/health: ${lastProbe}\nПоследний вывод:\n${tail}`
  )
}

export async function health(): Promise<{ status: string }> {
  try {
    const r = await serviceFetch(`${llamaApiUrl()}/health`, { signal: AbortSignal.timeout(5000) })
    const state=await r.json() as { status: string }
    return state.status==='ok' && !servingValidated ? {status:'checking model'} : state
  } catch {
    return { status: 'unreachable' }
  }
}

export async function validateLoadedModel(): Promise<void> {
  const child = serverProcess
  const result = await checkServingResponse(llamaApiUrl()).catch(error => {
    const stage = config.load().appLanguage === 'en' ? 'First model response' : 'Проверка первого ответа модели'
    const detail = [startupFailure, runtimeErrorDetail(error), ...lastServerLog.slice(-4)].filter(Boolean).join('\n')
    appendServerDebug('[startup-check] ' + detail)
    throw new Error(memoryError || stage + ': ' + detail)
  })
  if (!child || serverProcess !== child || child.exitCode !== null) throw new Error(memoryError || startupFailure || 'llama-server stopped during startup')
  try {
    fs.writeFileSync(path.join(dataDir(),'model-startup-check.json'),JSON.stringify({...result,quant:config.load().lastQuant,context:activeCtxSize},null,2))
  } catch (error) { appendServerDebug(`[startup-check] ${error}`) }
  servingValidated=true
}
