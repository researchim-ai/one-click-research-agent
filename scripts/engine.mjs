#!/usr/bin/env node
import fs from 'node:fs/promises'
import path from 'node:path'
import { createRequire } from 'node:module'

const args = process.argv.slice(2)
if (args.includes('--help')) {
  console.log('Recovery: --workspace DIR --session FILE --output DIR --inspect-recovery [--state-dir DIR] [--resolution-file FILE]')
  console.log('npm run engine -- --workspace DIR --prompt-file FILE --api-url http://127.0.0.1:18763 --output DIR [--config FILE] [--timeout-ms 180000] [--allow-file-writes] [--allow-commands | --allow-project-commands] [--protocol auto|general|research]')
  console.log('Use --engine-bundle FILE to reuse a production bundle built with npm run build:engine; otherwise an isolated bundle is built in --output.')
  process.exit(0)
}
const opts = {}
const allowed = new Set(['--engine-bundle', '--state-dir', '--resolution-file', '--workspace', '--prompt-file', '--api-url', '--output', '--config', '--timeout-ms', '--session', '--protocol'])
for (let i = 0; i < args.length; i++) {
  const key = args[i]
  if (key === '--inspect-recovery') { opts[key] = true; continue }
  if (key === '--allow-file-writes' || key === '--allow-commands' || key === '--allow-project-commands') { opts[key] = true; continue }
  if (!allowed.has(key) || !args[i + 1] || args[i + 1].startsWith('--')) throw new Error(`Invalid option: ${key}`)
  opts[key] = args[++i]
}
const recoveryMode = opts['--inspect-recovery'] || opts['--resolution-file']
for (const key of recoveryMode ? ['--workspace', '--session', '--output'] : ['--workspace', '--prompt-file', '--output']) if (!opts[key]) throw new Error(`${key} is required`)
const outputDir = path.resolve(opts['--output'])
const savedMetadata = opts['--session'] ? JSON.parse(await fs.readFile(opts['--session'], 'utf8')) : null
process.env.OCA_DATA_DIR = opts['--state-dir'] ? path.resolve(opts['--state-dir'])
  : savedMetadata?.engineStateDir ? path.resolve(savedMetadata.engineStateDir)
  : opts['--session'] ? path.join(path.dirname(path.resolve(opts['--session'])), 'app-data') : path.join(outputDir, 'app-data')
process.env.OCA_PROMPTS_DIR = path.resolve('prompts')
const engineBundle = opts['--engine-bundle'] ? path.resolve(opts['--engine-bundle']) : path.join(outputDir, 'engine.cjs')
const config = opts['--config'] ? JSON.parse(await fs.readFile(opts['--config'], 'utf8')) : { maxIterations: 12, generationMode: 'instruct' }
const timeoutMs = Number(opts['--timeout-ms'] || 180000)
if (!Number.isInteger(timeoutMs) || timeoutMs < 100 || timeoutMs > 3600000) throw new Error('--timeout-ms must be 100..3600000')
if (opts['--engine-bundle']) {
  if (!(await fs.stat(engineBundle)).isFile()) throw new Error('--engine-bundle must point to a built engine file')
} else {
  process.env.OCA_ENGINE_BUNDLE_PATH = engineBundle
  await import('./build-headless.mjs')
}
const engine = createRequire(import.meta.url)(engineBundle)
if (recoveryMode) {
  const session = JSON.parse(await fs.readFile(opts['--session'], 'utf8'))
  if (!session.id) throw new Error('Invalid session')
  if (opts['--resolution-file']) {
    const decision = JSON.parse(await fs.readFile(opts['--resolution-file'], 'utf8'))
    engine.resolveAgentAction(opts['--workspace'], session.id, decision.id, decision.status, decision.explanation)
  }
  await new Promise((resolve, reject) => process.stdout.write(JSON.stringify(engine.inspectAgentJournal(opts['--workspace'], session.id), null, 2) + '\n', error => error ? reject(error) : resolve()))
  process.exit(0)
}
if (opts['--protocol'] && !['auto','general','research'].includes(opts['--protocol'])) throw new Error('Invalid --protocol')
const result = await engine.runHeadless({ protocol: opts['--protocol'], workspace: opts['--workspace'],
  message: await fs.readFile(opts['--prompt-file'], 'utf8'), apiUrl: opts['--api-url'] || 'http://127.0.0.1:18763',
  outputDir, config, timeoutMs, sessionPath: opts['--session'], allowFileWrites: opts['--allow-file-writes'] === true, allowCommands: opts['--allow-commands'] === true, allowProjectCommands: opts['--allow-project-commands'] === true })
console.log(JSON.stringify(result, null, 2))
if (result.status !== 'completed') process.exitCode = 1
