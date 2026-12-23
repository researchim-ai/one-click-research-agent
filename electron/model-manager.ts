import { DEFAULT_QUANT } from '../model-selection'
import { appDataRoot } from './data-dir'
import { BrowserWindow } from 'electron'
import https from 'https'
import fs from 'fs'
import path from 'path'
import { pipeline } from 'node:stream/promises'
import { createHash } from 'node:crypto'
import { replaceFileSync, writeFileAtomic } from './atomic-file'
import type { DownloadProgress, ModelVariant } from './types'
import * as config from './config'
import { MODEL_VARIANTS, MODEL_FAMILIES, getModelFamily } from './resources'
import { resolveModelFiles, type ModelFile } from './model-files'


function findVariant(quant: string): ModelVariant | null {
  return MODEL_VARIANTS.find((v: ModelVariant) => v.quant === quant) ?? null
}

function receiptPath(quant: string) {
  return path.join(modelsDir(), '.' + quant + '.json')
}

function hasGgufHeader(file: string) {
  const fd = fs.openSync(file, 'r')
  try {
    const magic = Buffer.alloc(4)
    return fs.readSync(fd, magic, 0, 4, 0) === 4 && magic.toString() === 'GGUF'
  } finally { fs.closeSync(fd) }
}

// Existing offline installations predate download receipts. Both shipped
// two-part Q3 revisions use these lengths. New revisions use their own receipt.
const legacySizes: Record<string,number> = {
  'Qwen4-35B-A3B-UD-Q3_K_XL-00001-of-00002.gguf': 19360743520,
  'Qwen4-35B-A3B-UD-Q3_K_XL-00002-of-00002.gguf': 11520258240,
}

async function validPart(file: string, info: ModelFile) {
  if (!fs.existsSync(file) || (info.size && fs.statSync(file).size !== info.size) || !hasGgufHeader(file)) return false
  if (!info.lfs?.sha256) return true
  const hash = createHash('sha256')
  for await (const chunk of fs.createReadStream(file, { highWaterMark: 4 * 1024 * 1024 })) hash.update(chunk)
  return hash.digest('hex') === info.lfs.sha256.toLowerCase()
}

function findInstalledModelFile(files: string[], quant: string): string | null {
  const variant = findVariant(quant)
  const family = variant ? getModelFamily(variant.family) : null
  if (!family) return null // Retired selections must never silently select another model.
  const parts = resolveModelFiles(files.map(rfilename => ({ rfilename })), quant, family.filenameTag)
  if (!parts.length) return null
  try {
    const receipt = receiptPath(quant)
    const saved = fs.existsSync(receipt) ? JSON.parse(fs.readFileSync(receipt, 'utf8')) : null
    if (saved && saved.parts?.length !== parts.length) return null
    for (const [i, part] of parts.entries()) {
      const file = path.join(modelsDir(), part.rfilename)
      const {size,mtimeMs} = fs.statSync(file)
      const verified = saved?.parts[i]
      if (saved && (verified?.name !== part.rfilename || verified.size !== size || verified.mtimeMs !== mtimeMs)) return null
      if (!saved && legacySizes[part.rfilename] && legacySizes[part.rfilename] !== size) return null
      if (!hasGgufHeader(file)) return null
    }
    return parts[0].rfilename
  } catch { return null }
}

function getRepoId(quant: string): string {
  const variant = findVariant(quant)
  if (!variant) throw new Error('Эта модель больше не входит в каталог. Выберите Qwen4 или Qwen3.8-27B в настройках.')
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
  return getModelPath() !== null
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
      const req = https.get(u, { headers: { 'User-Agent': 'one-click-agent/0.1' } }, (res) => {
        if (res.statusCode && res.statusCode >= 300 && res.statusCode < 400 && res.headers.location) {
          res.resume(); get(new URL(res.headers.location, u).href)
          return
        }
        if (res.statusCode !== 200) { res.resume(); reject(new Error('Hugging Face HTTP ' + res.statusCode)); return }
        let data = ''
        res.on('data', (chunk) => (data += chunk))
        res.on('end', () => {
          try { resolve(JSON.parse(data)) } catch (e) { reject(e) }
        })
        res.on('error', reject)
      }).on('error', reject)
      req.setTimeout?.(60000, () => req.destroy(new Error('Нет данных от Hugging Face в течение 60 секунд.')))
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

      const req = https.get(u, { headers }, (res) => {
        if (res.statusCode && res.statusCode >= 300 && res.statusCode < 400 && res.headers.location) {
          res.resume(); doGet(new URL(res.headers.location, u).href)
          return
        }

        const isPartial = res.statusCode === 206
        const isOk = res.statusCode === 200

        if (!isOk && !isPartial) {
          res.resume()
          if (res.statusCode === 416 && existingBytes) {
            try { fs.truncateSync(tmp) } catch (error) { reject(error); return }
          }
          reject(new Error(`HTTP ${res.statusCode}`))
          return
        }

        if (isPartial && !res.headers['content-range']?.startsWith('bytes ' + existingBytes + '-')) {
          res.destroy()
          reject(new Error('Неверное смещение при докачке GGUF.'))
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
              percent: Math.min(99.9, Math.round(pct * 10) / 10),
              status: `Часть ${part.index}/${part.count}: ${dm} / ${totalMb} МБ${attempt > 1 ? ` [попытка ${attempt}]` : ''}`,
            })
            lastEmit = now
          }
        })

        pipeline(res, file).then(() => {
          const size = fs.statSync(tmp).size
          if (!res.complete || (total > 0 && size !== total) || (part.expectedSize && size !== part.expectedSize)) {
            throw new Error('Неполная часть GGUF: размер не совпадает.')
          }
          resolve()
        }).catch(reject)
      }).on('error', reject)
      req.setTimeout?.(60000, () => req.destroy(new Error('Нет данных от Hugging Face в течение 60 секунд.')))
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
  const parts = []
  writeFileAtomic(receiptPath(quant), JSON.stringify({revision, pending: true}))
  let completedBytes = 0
  let first = ''
  for (const [index, file] of files.entries()) {
    const dest = path.join(modelsDir(), path.basename(file.rfilename))
    if (!first) first = dest
    const part = { baseBytes: completedBytes, totalBytes, index: index + 1, count: files.length, expectedSize: file.size }
    const verify = async (target: string) => {
      if (!fs.existsSync(target)) return false
      const received = completedBytes + (target === dest ? 0 : file.size ?? 0)
      emitProgress(win, {downloadedMb: received/1048576, totalMb: totalBytes/1048576,
        percent: totalBytes ? Math.min(99.9, received/totalBytes*100) : 0, status: 'Проверка GGUF ' + part.index + '/' + part.count + '…'})
      return validPart(target, file)
    }
    if (!await verify(dest)) {
      const encodedPath = file.rfilename.split('/').map(encodeURIComponent).join('/')
      const url = `https://huggingface.co/${repoId}/resolve/${revision}/${encodedPath}`
      let lastError: Error | null = null
      for (let attempt = 1; attempt <= MAX_RETRIES; attempt++) {
        try {
          const tmp = dest + '.part'
          const size = fs.existsSync(tmp) ? fs.statSync(tmp).size : 0
          if (file.size && size > file.size) fs.truncateSync(tmp)
          if (!file.size || size !== file.size) await downloadWithResume(url, dest, win, attempt, part)
          if (!await verify(tmp)) {
            fs.truncateSync(tmp)
            throw new Error('Проверка заголовка или SHA-256 GGUF не пройдена.')
          }
          replaceFileSync(tmp, dest)
          lastError = null
          break
        }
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
      if (lastError) throw new Error(`Часть ${index+1}/${files.length} (${path.basename(dest)}): ${lastError.message}`)
    }
    const {size,mtimeMs} = fs.statSync(dest)
    parts.push({name:path.basename(dest), size, mtimeMs, sha256:file.lfs?.sha256})
    completedBytes += size
  }
  writeFileAtomic(receiptPath(quant), JSON.stringify({revision, parts}))
  emitProgress(win, { downloadedMb: completedBytes/1048576, totalMb: completedBytes/1048576, percent: 100, status: `Модель скачана: все части (${files.length}).` })
  return first
}
