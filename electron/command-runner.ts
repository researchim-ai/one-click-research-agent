import { claimCommand, commandEnv } from './command-security'
import { isolatedLaunch } from './command-isolation'
import { existsSync } from 'node:fs'
import { AsyncLocalStorage } from 'node:async_hooks'
import { spawn, execFile } from 'node:child_process'
import path from 'node:path'
import { StringDecoder } from 'node:string_decoder'

export class CommandCleanupError extends Error {}
export interface CommandProcessEvent { pid: number; state: 'started' | 'stopped' }
export interface CommandProgress { pid?: number; elapsedMs: number; stdout: string; stderr: string }
interface CommandRuntime { signal: AbortSignal; onProcess?: (event: CommandProcessEvent) => void; onProgress?: (progress: CommandProgress) => void; onOutput?: (stream: 'stdout' | 'stderr', chunk: Buffer) => void }
const runtime = new AsyncLocalStorage<CommandRuntime>()
export const withCommandRuntime = <T>(value: CommandRuntime, action: () => T): T => runtime.run(value, action)
export interface CommandOptions { cwd: string; env?: NodeJS.ProcessEnv; toolEnv?: Record<string,string>; signal?: AbortSignal; timeoutMs?: number; maxBytes?: number; progressIntervalMs?: number }
export interface CommandResult { code: number; stdout: string; stderr: string; canceled: boolean; timedOut: boolean; outputLimited: boolean; backgroundTerminated?: boolean }
const delay = (ms: number) => new Promise<void>(resolve => setTimeout(resolve, ms))
function groupAlive(pid: number): boolean { try { process.kill(-pid, 0); return true } catch (error: any) { if (error.code === 'ESRCH') return false; throw error } }

/** Only call with a PID recorded for a command this run created. POSIX commands
 * lead their own group; Windows taskkill /T covers the recorded process tree.
 * https://nodejs.org/docs/latest-v20.x/api/child_process.html#optionsdetached
 * https://learn.microsoft.com/windows-server/administration/windows-commands/taskkill
 */
export async function terminateCommandTree(pid: number, force = true): Promise<void> {
  if (!Number.isSafeInteger(pid) || pid <= 1 || pid === process.pid) throw new Error('Invalid owned command PID')
  if (process.platform !== 'win32') {
    try { process.kill(-pid, force ? 'SIGKILL' : 'SIGTERM') } catch (error: any) { if (error.code !== 'ESRCH') throw error }
    return
  }
  const taskkill = path.win32.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'taskkill.exe')
  await new Promise<void>((resolve, reject) => {
    execFile(taskkill, ['/PID', String(pid), '/T', '/F'], { windowsHide: true, timeout: 10000 }, error => {
      if (!error) { resolve(); return }
      try { process.kill(pid, 0) } catch (absent: any) { if (absent.code === 'ESRCH') { resolve(); return } }
      reject(new Error('Could not terminate owned command tree: ' + error.message))
    })
  })
}

/** No shell interpolation is performed by this module: the command itself is an
 * explicitly approved shell program. Output, duration and cancellation are bounded.
 */
export async function runShellCommand(command: string, options: CommandOptions): Promise<CommandResult> {
  if (!command.trim()) throw new Error('Command must not be empty')
  const scoped = runtime.getStore(), signal = options.signal ?? scoped?.signal
  const canceledResult = (): CommandResult => ({ code: -1, stdout: '', stderr: '', canceled: true, timedOut: false, outputLimited: false })
  if (signal?.aborted) return canceledResult()
  const timeoutMs = options.timeoutMs ?? 120000, maxBytes = options.maxBytes ?? 10 * 1024 * 1024
  if (!Number.isInteger(timeoutMs) || timeoutMs < 1 || !Number.isInteger(maxBytes) || maxBytes < 1) throw new Error('Invalid command limits')
  const decision = claimCommand(command)
  const isolated = decision?.isolated ? isolatedLaunch(command, decision.workspace, options.cwd) : undefined
  const env = isolated ? {} : { ...commandEnv(options.env ?? process.env), ...options.toolEnv }
  const bash = process.platform !== 'win32' && existsSync('/bin/bash')
  const shell = isolated ?? (bash
    ? { file:'/bin/bash', args:['--noprofile','--norc','-o','pipefail','-c',command] }
    : { file:'/bin/sh', args:['-c',command] })
  const child = process.platform === 'win32'
    ? spawn(command, { shell: process.env.ComSpec || 'cmd.exe', cwd: options.cwd, env, windowsHide: true, stdio: ['ignore','pipe','pipe'] })
    : spawn(shell.file, shell.args, { cwd: options.cwd, env, detached: true, stdio: ['ignore','pipe','pipe'] })
  const stdout: Buffer[] = [], stderr: Buffer[] = []
  const started = Date.now(), outDecoder = new StringDecoder('utf8'), errDecoder = new StringDecoder('utf8')
  let outTail = '', errTail = '', backgroundTerminated = false, observerFailed: Error | null = null
  let bytes = 0, canceled = false, timedOut = false, outputLimited = false, stopping: Promise<void> | null = null, stopError: Error | null = null
  const pid = child.pid
  let releaseStop!: () => void
  const stopFinished = new Promise<void>(resolve => { releaseStop = resolve })
  // Cleanup errors remain a rejected durable action; an uncertain effect is never
  // written as a successful/canceled command receipt.
  const stop = () => {
    if (stopping || !pid) return
    stopping = (async () => {
      await terminateCommandTree(pid, process.platform === 'win32')
      if (process.platform !== 'win32') { await delay(250); await terminateCommandTree(pid, true) }
    })().catch(error => { stopError = new CommandCleanupError(String(error.message ?? error)) }).finally(releaseStop)
  }
  const collect = (target: Buffer[], chunk: Buffer, stream: 'stdout' | 'stderr') => {
    const left = Math.max(0, maxBytes - bytes)
    if (left) { const part = chunk.subarray(0, left); target.push(part); bytes += part.length; try { scoped?.onOutput?.(stream, part) } catch (error: any) { observerFailed = error; stop() } }
    if (chunk.length > left) { outputLimited = true; stop() }
  }
  child.stdout.on('data', chunk => { collect(stdout, chunk, 'stdout'); outTail = (outTail + outDecoder.write(chunk)).slice(-4000) })
  child.stderr.on('data', chunk => { collect(stderr, chunk, 'stderr'); errTail = (errTail + errDecoder.write(chunk)).slice(-4000) })
  const onAbort = () => { canceled = true; stop() }
  signal?.addEventListener('abort', onAbort, { once: true })
  const timer = setTimeout(() => { timedOut = true; stop() }, timeoutMs)
  const closed = new Promise<{ code: number | null; error?: Error }>(resolve => {
    let launchError: Error | undefined
    child.once('error', error => { launchError = error })
    child.once('close', code => resolve({ code, error: launchError }))
  })
  const reportProgress = () => {
    if (!scoped?.onProgress || observerFailed) return
    try { scoped.onProgress({ pid, elapsedMs: Date.now() - started, stdout: outTail, stderr: errTail }) }
    catch (error: any) { observerFailed = error; stop() }
  }
  const progressTimer = scoped?.onProgress ? setInterval(reportProgress, Math.max(10, options.progressIntervalMs ?? 5000)) : undefined
  try {
    if (pid) { try { scoped?.onProcess?.({ pid, state: 'started' }) } catch (error: any) { observerFailed = error; stop() } }
    if (signal?.aborted) onAbort()
    const stoppedClose = stopFinished.then(async () => {
      if (stopError) throw stopError
      let drainTimer: ReturnType<typeof setTimeout> | undefined
      try {
        return await Promise.race([closed, new Promise<never>((_resolve, reject) => {
          drainTimer = setTimeout(() => reject(new CommandCleanupError('Command cleanup could not confirm closed output pipes; review partial effects.')), 1000)
        })])
      } finally { if (drainTimer) clearTimeout(drainTimer) }
    })
    const result = await Promise.race([closed, stoppedClose])
    // Close can precede descendants exiting (e.g. inherited handles are closed).
    // Always finish group cleanup before returning the command result.
    reportProgress()
    if (stopping) await stopping
    else if (pid && process.platform !== 'win32' && groupAlive(pid)) { backgroundTerminated = true; stop(); if (stopping) await stopping }
    if (stopError) throw stopError
    if (observerFailed) throw observerFailed
    if (result.error) throw result.error
    return { code: canceled || timedOut || outputLimited || backgroundTerminated ? -1 : result.code ?? -1,
      stdout: Buffer.concat(stdout).toString('utf8'), stderr: Buffer.concat(stderr).toString('utf8'), canceled, timedOut, outputLimited, backgroundTerminated }
  } catch (error) {
    if (error instanceof CommandCleanupError) {
      stopError = error
      child.stdout.destroy(); child.stderr.destroy(); child.unref()
    }
    throw error
  } finally {
    if (progressTimer) clearInterval(progressTimer)
    clearTimeout(timer); signal?.removeEventListener('abort', onAbort)
    if (pid && !stopError) scoped?.onProcess?.({ pid, state: 'stopped' })
  }
}
export function formatCommandResult(result: CommandResult): string {
  const note = result.canceled ? '[Canceled: command stopped; earlier partial effects may remain.]'
    : result.timedOut ? '[Timed out: command process tree stopped.]'
    : result.outputLimited ? '[Output limit exceeded: command process tree stopped.]'
    : result.backgroundTerminated ? '[Incomplete: shell exited with background processes still running; owned process group stopped. Run long work in the foreground with timeout_ms up to 3600000; do not detach it to bypass cancellation.]' : ''
  let text = result.stdout + (result.stderr ? (result.stdout.endsWith('\n') || !result.stdout ? '' : '\n') + result.stderr : '')
  if (text.length > 80000) text = text.slice(0, 40000) + '\n… [middle truncated] …\n' + text.slice(-40000)
  return `Exit code: ${result.code}\n${note ? note + '\n' : ''}${text}`
}
