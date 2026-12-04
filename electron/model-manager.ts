import { appDataRoot } from './data-dir'
import { BrowserWindow } from 'electron'
import https from 'https'
import fs from 'fs'
import path from 'path'
import os from 'os'
import type { DownloadProgress, ModelVariant } from './types'
import * as config from './config'
import { MODEL_VARIANTS, MODEL_FAMILIES, getModelFamily } from './resources'
import { resolveModelFiles, type ModelFile } from './model-files'

const DEFAULT_QUANT = '27-UD-Q4_K_XL'

function findVariant(quant: string): ModelVariant | null {
  return MODEL_VARIANTS.find((v: ModelVariant) => v.quant === quant) ?? null
}

function findInstalledModelFile(files: string[], quant: string): string | null {
  const variant = findVariant(quant)
  const family = variant ? getModelFamily(variant.family) : null
  if (!family) return null // Retired selections must never silently select another model.
  const parts = resolveModelFiles(files.map(rfilename => ({ rfilename })), quant, family.filenameTag)
  if (!parts.length || parts.some(f => fs.statSync(path.join(modelsDir(), f.rfilename)).size === 0)) return null
  return parts[0].rfilename
}

function getRepoId(quant: string): string {
  const variant = findVariant(quant)
  if (!variant) throw new Error('Эта модель больше не входит в каталог. Выберите Qwen4, Qwen3.8-27B или Qwen 9B в настройках.')
  return variant.repoId ?? getModelFamily(variant.family)!.repoId
}

export { MODEL_FAMILIES }
const MAX_RETRIES = 3
const RETRY_BASE_MS = 2000

let selectedQuant: string = config.get('lastQuant') || DEFAULT_QUANT

export function getSelectedQuant(): string {
  return selectedQuant
}

export function setSelectedQuant(q: string) {
  selectedQuant = q
  config.set('lastQuant', q)
}

export function dataDir(): string {
  const d = appDataRoot()
  fs.mkdirSync(d, { recursive: true })
  return d
}

export function modelsDir(): string {
  const d = path.join(dataDir(), 'models')
  fs.mkdirSync(d, { recursive: true })
  return d
}

export function getModelPath(): string | null {
  const dir = modelsDir()
  if (!fs.existsSync(dir)) return null
  const files = fs.readdirSync(dir).filter((f) => f.endsWith('.gguf'))
  const match = findInstalledModelFile(files, selectedQuant)
  if (match) return path.join(dir, match)
  return null
}

export function isDownloaded(): boolean {
  const dir = modelsDir()
  if (!fs.existsSync(dir)) return false
  const files = fs.readdirSync(dir).filter((f) => f.endsWith('.gguf'))
  return findInstalledModelFile(files, selectedQuant) !== null
}

async function findModelFilenames(quant: string): Promise<{ files: ModelFile[]; revision: string }> {
  const repoId = getRepoId(quant)
  const body = await fetchJson(`https://huggingface.co/api/models/${repoId}?blobs=true`)
  const family = getModelFamily(findVariant(quant)!.family)!
  const parts = resolveModelFiles(body.siblings ?? [], quant, family.filenameTag)
  if (!parts.length) throw new Error(`Не найден полный набор GGUF для ${family.label} ${quant}. Неполные части модели не запускаются.`)
  if (!/^[a-f0-9]{40}$/i.test(body.sha ?? '')) throw new Error('Не удалось определить ревизию модели для согласованной загрузки частей.')
  return { files: parts, revision: body.sha }
}

function fetchJson(url: string): Promise<any> {
  return new Promise((resolve, reject) => {
    const get = (u: string) => {
      https.get(u, { headers: { 'User-Agent': 'one-click-agent/0.1' } }, (res) => {
        if (res.statusCode && res.statusCode >= 300 && res.statusCode < 400 && res.headers.location) {
          get(res.headers.location)
          return
        }
        let data = ''
        res.on('data', (chunk) => (data += chunk))
        res.on('end', () => {
          try { resolve(JSON.parse(data)) } catch (e) { reject(e) }
        })
        res.on('error', reject)
      }).on('error', reject)
    }
    get(url)
  })
}

function emitProgress(win: BrowserWindow, p: DownloadProgress) {
  // Download progress streams in asynchronously; if the window was closed mid-download the
  // BrowserWindow/webContents is destroyed and a naive send throws "Object has been destroyed".
  if (!win || win.isDestroyed() || win.webContents.isDestroyed()) return
  try { win.webContents.send('download-progress', p) } catch {}
}

function sleep(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms))
}

function downloadWithResume(
  url: string, dest: string, win: BrowserWindow, attempt: number,
  part: { baseBytes: number; totalBytes: number; index: number; count: number; expectedSize?: number },
): Promise<void> {
  return new Promise((resolve, reject) => {
    const tmp = dest + '.part'
    let existingBytes = 0
    try {
      const stat = fs.statSync(tmp)
      existingBytes = stat.size
    } catch {}

    const doGet = (u: string) => {
      const headers: Record<string, string> = { 'User-Agent': 'one-click-agent/0.1' }
      if (existingBytes > 0) {
        headers['Range'] = `bytes=${existingBytes}-`
      }

      https.get(u, { headers }, (res) => {
        if (res.statusCode && res.statusCode >= 300 && res.statusCode < 400 && res.headers.location) {
          doGet(res.headers.location)
          return
        }

        const isPartial = res.statusCode === 206
        const isOk = res.statusCode === 200

        if (!isOk && !isPartial) {
          reject(new Error(`HTTP ${res.statusCode}`))
          return
        }

        // If server ignores Range and sends full file, reset
        if (isOk && existingBytes > 0) {
          existingBytes = 0
        }

        const contentLength = parseInt(res.headers['content-length'] ?? '0', 10)
        const total = isPartial ? existingBytes + contentLength : contentLength
        const totalMb = Math.round(total / (1024 * 1024))
        let downloaded = existingBytes
        let lastEmit = 0

        const file = fs.createWriteStream(tmp, { flags: isPartial ? 'a' : 'w' })
        res.pipe(file)

        res.on('data', (chunk: Buffer) => {
          downloaded += chunk.length
          const now = Date.now()
          if (now - lastEmit > 500) {
            const dm = Math.round(downloaded / (1024 * 1024))
            const aggregateTotal = part.totalBytes || total
            const pct = aggregateTotal > 0 ? (part.baseBytes + downloaded) / aggregateTotal * 100 : 0
            emitProgress(win, {
              downloadedMb: Math.round((part.baseBytes + downloaded) / 1048576),
              totalMb: Math.round(aggregateTotal / 1048576),
              percent: Math.round(pct * 10) / 10,
              status: `Часть ${part.index}/${part.count}: ${dm} / ${totalMb} МБ${attempt > 1 ? ` [попытка ${attempt}]` : ''}`,
            })
            lastEmit = now
          }
        })

        file.on('finish', () => {
          file.close(() => {
            try {
              const size = fs.statSync(tmp).size
              if (!res.complete || (total > 0 && size !== total) || (part.expectedSize && size !== part.expectedSize)) {
                reject(new Error('Неполная часть GGUF: размер не совпадает.')); return
              }
              fs.renameSync(tmp, dest)
              resolve()
            } catch (error) { reject(error) }
          })
        })

        res.on('aborted', () => { file.destroy(); reject(new Error('Загрузка части модели прервана.')) })
        res.on('error', (e) => { file.destroy(); reject(e) })
        file.on('error', (e) => { res.destroy(); reject(e) })
      }).on('error', reject)
    }
    doGet(url)
  })
}

export async function download(win: BrowserWindow): Promise<string> {
  const quant = selectedQuant
  const repoId = getRepoId(quant)
  emitProgress(win, { downloadedMb: 0, totalMb: 0, percent: 0, status: 'Поиск частей модели…' })
  const { files, revision } = await findModelFilenames(quant)
  const totalBytes = files.reduce((sum, f) => sum + (f.size ?? 0), 0)
  let completedBytes = 0
  let first = ''
  for (const [index, file] of files.entries()) {
    const dest = path.join(modelsDir(), path.basename(file.rfilename))
    if (!first) first = dest
    const part = { baseBytes: completedBytes, totalBytes, index: index + 1, count: files.length, expectedSize: file.size }
    let already = false
    try { const size = fs.statSync(dest).size; already = size > 0 && (!file.size || size === file.size) } catch {}
    if (!already) {
      const encodedPath = file.rfilename.split('/').map(encodeURIComponent).join('/')
      const url = `https://huggingface.co/${repoId}/resolve/${revision}/${encodedPath}`
      let lastError: Error | null = null
      for (let attempt = 1; attempt <= MAX_RETRIES; attempt++) {
        try { await downloadWithResume(url, dest, win, attempt, part); lastError = null; break }
        catch (e: any) {
          lastError = e
          if (attempt < MAX_RETRIES) {
            const delay = RETRY_BASE_MS * Math.pow(2, attempt - 1)
            emitProgress(win, { downloadedMb: completedBytes / 1048576, totalMb: totalBytes / 1048576, percent: totalBytes ? completedBytes / totalBytes * 100 : 0,
              status: `Часть ${index+1}/${files.length}: ${e.message}. Повтор через ${delay/1000}с…` })
            await sleep(delay)
          }
        }
      }
      if (lastError) throw lastError
    }
    completedBytes += fs.statSync(dest).size
  }
  emitProgress(win, { downloadedMb: completedBytes/1048576, totalMb: completedBytes/1048576, percent: 100, status: `Модель скачана: все части (${files.length}).` })
  return first
}
