import { useState, useCallback } from 'react'

export type FileKind = 'text' | 'image' | 'pdf' | 'video' | 'audio' | 'binary'

export interface OpenFile {
  path: string
  name: string
  content: string
  diskContent?: string
  language: string
  lines: number
  size: number
  kind: FileKind
  /** base64 data URL for previewable media (image/pdf/audio/video); null for binary/oversized. */
  dataUrl?: string | null
  mime?: string
  tooLarge?: boolean
}

const IMAGE_EXT = new Set(['png', 'jpg', 'jpeg', 'jfif', 'gif', 'webp', 'bmp', 'ico', 'svg', 'avif', 'apng'])
const PDF_EXT = new Set(['pdf'])
const VIDEO_EXT = new Set(['mp4', 'm4v', 'webm', 'mov', 'mkv', 'ogv', 'avi'])
const AUDIO_EXT = new Set(['mp3', 'wav', 'ogg', 'oga', 'flac', 'm4a', 'aac', 'opus'])
// Common opaque binary formats — shown as a metadata placeholder, never as text.
const BINARY_EXT = new Set([
  'zip', 'tar', 'gz', 'tgz', 'bz2', 'xz', '7z', 'rar',
  'exe', 'dll', 'so', 'dylib', 'bin', 'o', 'a', 'node', 'wasm',
  'class', 'jar', 'pyc', 'pdb',
  'woff', 'woff2', 'ttf', 'otf', 'eot',
  'doc', 'docx', 'xls', 'xlsx', 'ppt', 'pptx', 'odt', 'ods', 'odp',
  'psd', 'ai', 'sketch', 'fig', 'blend',
  'db', 'sqlite', 'sqlite3', 'dat', 'pack', 'idx',
])

function detectKind(filename: string): FileKind {
  const ext = filename.toLowerCase().split('.').pop() ?? ''
  if (IMAGE_EXT.has(ext)) return 'image'
  if (PDF_EXT.has(ext)) return 'pdf'
  if (VIDEO_EXT.has(ext)) return 'video'
  if (AUDIO_EXT.has(ext)) return 'audio'
  if (BINARY_EXT.has(ext)) return 'binary'
  return 'text'
}

const EXT_TO_LANG: Record<string, string> = {
  // JavaScript / TypeScript
  ts: 'typescript', tsx: 'typescript', js: 'javascript', jsx: 'javascript',
  mjs: 'javascript', cjs: 'javascript', mts: 'typescript', cts: 'typescript',

  // Web
  html: 'xml', htm: 'xml', xml: 'xml', svg: 'xml', xhtml: 'xml', xsl: 'xml',
  css: 'css', scss: 'scss', less: 'less', sass: 'scss', styl: 'stylus',
  vue: 'xml', svelte: 'xml', astro: 'xml',

  // Data / Config
  json: 'json', jsonc: 'json', json5: 'json',
  yml: 'yaml', yaml: 'yaml', toml: 'ini',
  ini: 'ini', cfg: 'ini', conf: 'ini', properties: 'ini',
  env: 'bash', dotenv: 'bash',

  // Python
  py: 'python', pyw: 'python', pyi: 'python', pyx: 'python',

  // Systems
  c: 'c', h: 'c',
  cpp: 'cpp', cc: 'cpp', cxx: 'cpp', hpp: 'cpp', hxx: 'cpp', hh: 'cpp',
  rs: 'rust',
  go: 'go',
  zig: 'zig',

  // JVM
  java: 'java', kt: 'kotlin', kts: 'kotlin', scala: 'scala', groovy: 'groovy',
  gradle: 'groovy', clj: 'clojure', cljs: 'clojure',

  // .NET
  cs: 'csharp', fs: 'fsharp', vb: 'vbnet', xaml: 'xml', csproj: 'xml',

  // Mobile
  swift: 'swift', m: 'objectivec', mm: 'objectivec',
  dart: 'dart',

  // Scripting
  rb: 'ruby', php: 'php', pl: 'perl', pm: 'perl',
  lua: 'lua', r: 'r', R: 'r', jl: 'julia',
  ex: 'elixir', exs: 'elixir', erl: 'erlang', hrl: 'erlang',
  hs: 'haskell', ml: 'ocaml', mli: 'ocaml',
  nim: 'nim', cr: 'crystal',

  // Shell
  sh: 'bash', bash: 'bash', zsh: 'bash', fish: 'bash',
  ps1: 'powershell', psm1: 'powershell', psd1: 'powershell',
  bat: 'dos', cmd: 'dos',

  // Query / DB
  sql: 'sql', graphql: 'graphql', gql: 'graphql', prisma: 'prisma',

  // Markup / Docs
  md: 'markdown', mdx: 'markdown', rst: 'plaintext',
  tex: 'latex', latex: 'latex', bib: 'bibtex',

  // DevOps / Infra
  dockerfile: 'dockerfile', makefile: 'makefile',
  tf: 'hcl', hcl: 'hcl', nix: 'nix',
  cmake: 'cmake',

  // Misc
  proto: 'protobuf', thrift: 'thrift',
  wasm: 'wasm', wat: 'wasm',
  diff: 'diff', patch: 'diff',
  gitignore: 'plaintext', editorconfig: 'ini',
  txt: 'plaintext', log: 'plaintext', csv: 'plaintext',
  lock: 'json',
}

export function detectLanguage(filename: string): string {
  const lower = filename.toLowerCase()
  // Special filenames
  if (lower === 'dockerfile' || lower.startsWith('dockerfile.')) return 'dockerfile'
  if (lower === 'makefile' || lower === 'gnumakefile') return 'makefile'
  if (lower === 'cmakelists.txt') return 'cmake'
  if (lower === 'vagrantfile') return 'ruby'
  if (lower === 'gemfile' || lower === 'rakefile') return 'ruby'
  if (lower === 'justfile') return 'makefile'
  if (lower === '.gitignore' || lower === '.dockerignore') return 'plaintext'
  if (lower === '.env' || lower.startsWith('.env.')) return 'bash'
  if (lower === 'nginx.conf') return 'nginx'
  const ext = lower.split('.').pop() ?? ''
  return EXT_TO_LANG[ext] ?? 'plaintext'
}

interface EditorState { openFiles: OpenFile[]; activeFilePath: string | null }
const emptyEditor: EditorState = { openFiles: [], activeFilePath: null }

/** Retain drafts and tabs per task. Late reads update their original task only. */
export function useEditor(scope = '') {
  const [contexts, setContexts] = useState<Map<string, EditorState>>(() => new Map())
  const { openFiles, activeFilePath } = contexts.get(scope) ?? emptyEditor
  const update = useCallback((fn: (state: EditorState) => EditorState) => {
    setContexts(previous => {
      const next = new Map(previous)
      next.set(scope, fn(previous.get(scope) ?? emptyEditor))
      return next
    })
  }, [scope])
  const setActiveFilePath = useCallback((filePath: string | null) => update(state => ({ ...state, activeFilePath: filePath })), [update])
  const openFile = useCallback(async (filePath: string) => {
    if (openFiles.some(f => f.path === filePath)) { setActiveFilePath(filePath); return }
    const name = filePath.split(/[/\\]/).pop() ?? filePath, kind = detectKind(name)
    try {
      let file: OpenFile
      if (kind === 'text') {
        const { content, size, lines } = await window.api.readFileContent(filePath)
        file = { path: filePath, name, content, diskContent: content, language: detectLanguage(name), lines, size, kind }
      } else {
        const { dataUrl, size, mime, tooLarge } = await window.api.readFileDataUrl(filePath)
        file = { path: filePath, name, content: '', language: 'plaintext', lines: 0, size, kind, dataUrl, mime, tooLarge }
      }
      update(state => ({ openFiles: state.openFiles.some(f => f.path === filePath) ? state.openFiles : [...state.openFiles, file], activeFilePath: filePath }))
    } catch (e: any) { console.error('Failed to open file:', e) }
  }, [openFiles, update, setActiveFilePath])
  const closeFile = useCallback((filePath: string) => update(state => {
    const files = state.openFiles.filter(f => f.path !== filePath), index = state.openFiles.findIndex(f => f.path === filePath)
    return { openFiles: files, activeFilePath: state.activeFilePath === filePath ? files[Math.min(index, files.length-1)]?.path ?? null : state.activeFilePath }
  }), [update])
  const refreshFile = useCallback(async (filePath: string, force = false) => {
    const target = openFiles.find(f => f.path === filePath)
    if (!target || target.kind !== 'text' || (!force && target.diskContent !== undefined && target.content !== target.diskContent)) return
    try {
      const { content, size, lines } = await window.api.readFileContent(filePath)
      update(state => ({...state, openFiles: state.openFiles.map(f => f.path === filePath && f.content === target.content ? {...f, content, diskContent: content, size, lines} : f)}))
    } catch {}
  }, [openFiles, update])
  const updateFileContent = useCallback((filePath: string, content: string) => update(state => ({ ...state,
    openFiles: state.openFiles.map(f => f.path === filePath ? { ...f, content, lines: content.split('\n').length } : f),
  })), [update])
  const closeAll = useCallback(() => update(() => emptyEditor), [update])
  const closeOthers = useCallback((keepPath: string) => update(state => ({openFiles: state.openFiles.filter(f => f.path === keepPath), activeFilePath: keepPath})), [update])
  return { openFiles, activeFile: openFiles.find(f => f.path === activeFilePath) ?? null, activeFilePath,
    openFile, closeFile, closeAll, closeOthers, refreshFile, updateFileContent, setActiveFilePath }
}
