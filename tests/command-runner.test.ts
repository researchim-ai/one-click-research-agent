import { it, expect, vi } from 'vitest'
import fs from 'node:fs'
import path from 'node:path'
import os from 'node:os'
import { runShellCommand, formatCommandResult, withCommandRuntime, terminateCommandTree, CommandCleanupError } from '../electron/command-runner'
const cmd = (file: string) => `"${process.execPath}" "${file}"`
const wait = async (test: () => boolean) => { const end = Date.now() + 5000; while (!test()) { if (Date.now() > end) throw new Error('Timed out waiting for fixture'); await new Promise(r => setTimeout(r, 10)) } }
it('keeps exit codes and both output streams without blocking the event loop', async () => {
  const ws = fs.mkdtempSync(path.join(os.tmpdir(),'command-output-'))
  try {
    const file = path.join(ws,'check.cjs'); fs.writeFileSync(file,"console.log('STDOUT_NONCE');console.error('STDERR_NONCE');setTimeout(()=>process.exit(7),30)")
    let timerFired = false; setTimeout(()=> { timerFired = true },5)
    const result = await runShellCommand(cmd(file), { cwd: ws })
    expect(timerFired).toBe(true); expect(result.code).toBe(7)
    expect(formatCommandResult(result)).toContain('STDOUT_NONCE'); expect(formatCommandResult(result)).toContain('STDERR_NONCE')
  } finally { fs.rmSync(ws,{recursive:true,force:true}) }
})
it('cancels a running command and its ordinary descendants before returning', async () => {
  const ws=fs.mkdtempSync(path.join(os.tmpdir(),'command-tree-')), controller=new AbortController()
  try {
    const marker=path.join(ws,'late-effect'),ready=path.join(ws,'ready'),child=path.join(ws,'child.cjs'),parent=path.join(ws,'parent.cjs')
    fs.writeFileSync(child,`const fs=require('node:fs');fs.writeFileSync(${JSON.stringify(ready)},'ready');setTimeout(()=>fs.writeFileSync(${JSON.stringify(marker)},'BAD'),1200);setInterval(()=>{},1000);`)
    fs.writeFileSync(parent,`require('node:child_process').spawn(process.execPath,[${JSON.stringify(child)}],{stdio:'inherit'});setInterval(()=>{},1000);`)
    const run=runShellCommand(cmd(parent),{cwd:ws,signal:controller.signal,timeoutMs:10000})
    await wait(()=>fs.existsSync(ready)); const start=Date.now(); controller.abort()
    expect((await run).canceled).toBe(true); expect(Date.now()-start).toBeLessThan(4000)
    await new Promise(r=>setTimeout(r,1400)); expect(fs.existsSync(marker)).toBe(false)
  } finally { controller.abort(); fs.rmSync(ws,{recursive:true,force:true}) }
},10000)
it('enforces timeout, output limits, and cancellation before spawn',async()=>{
  const ws=fs.mkdtempSync(path.join(os.tmpdir(),'command-limits-'))
  try {
    const script=path.join(ws,'loop.cjs');fs.writeFileSync(script,"setInterval(()=>console.log('output'),1)")
    expect((await runShellCommand(cmd(script),{cwd:ws,timeoutMs:80})).timedOut).toBe(true)
    const limited=await runShellCommand(cmd(script),{cwd:ws,maxBytes:24,timeoutMs:3000});expect(limited.outputLimited).toBe(true);expect(Buffer.byteLength(limited.stdout)+Buffer.byteLength(limited.stderr)).toBeLessThanOrEqual(24)
    const controller=new AbortController();controller.abort();expect((await runShellCommand(cmd(script),{cwd:ws,signal:controller.signal})).canceled).toBe(true)
  }finally{fs.rmSync(ws,{recursive:true,force:true})}
},10000)
it('cancellation of one process group leaves a concurrently running command alive',async()=>{
  const ws=fs.mkdtempSync(path.join(os.tmpdir(),'command-isolation-')),controller=new AbortController()
  try{
    const a=path.join(ws,'a.cjs'),b=path.join(ws,'b.cjs'),ready=path.join(ws,'ready')
    fs.writeFileSync(a,`require('node:fs').writeFileSync(${JSON.stringify(ready)},'ready');setInterval(()=>{},1000);`)
    fs.writeFileSync(b,"setTimeout(()=>console.log('SURVIVING_COMMAND'),500)")
    const first=runShellCommand(cmd(a),{cwd:ws,signal:controller.signal}),second=runShellCommand(cmd(b),{cwd:ws})
    await wait(()=>fs.existsSync(ready));controller.abort()
    expect((await first).canceled).toBe(true);const survivor=await second;expect(survivor.code).toBe(0);expect(survivor.stdout).toContain('SURVIVING_COMMAND')
  }finally{controller.abort();fs.rmSync(ws,{recursive:true,force:true})}
})
it('keeps final test summaries when presenting long command output',()=>{
  const output=formatCommandResult({code:0,stdout:'x'.repeat(100000)+'\nFINAL_TEST_SUMMARY',stderr:'',canceled:false,timedOut:false,outputLimited:false})
  expect(output).toContain('FINAL_TEST_SUMMARY');expect(output.length).toBeLessThan(80200)
})

it.skipIf(process.platform === 'win32')('reports an unconfirmed cleanup as an error and keeps the PID registered for parent recovery',async()=>{
  const ws=fs.mkdtempSync(path.join(os.tmpdir(),'command-cleanup-error-')),controller=new AbortController()
  let pid=0,stopped=false
  try{
    const script=path.join(ws,'wait.cjs'),ready=path.join(ws,'ready')
    fs.writeFileSync(script,`require('node:fs').writeFileSync(${JSON.stringify(ready)},'ready');setInterval(()=>{},1000);`)
    const run=withCommandRuntime({signal:controller.signal,onProcess:event=>{pid=event.pid;if(event.state==='stopped')stopped=true}},()=>runShellCommand(cmd(script),{cwd:ws}))
    await wait(()=>fs.existsSync(ready))
    const kill=vi.spyOn(process,'kill').mockImplementationOnce(()=>{throw Object.assign(new Error('fixture denied termination'),{code:'EPERM'})})
    controller.abort();await expect(run).rejects.toBeInstanceOf(CommandCleanupError);kill.mockRestore()
    expect(stopped).toBe(false);expect(pid).toBeGreaterThan(1)
  }finally{vi.restoreAllMocks();if(pid)await terminateCommandTree(pid);controller.abort();fs.rmSync(ws,{recursive:true,force:true})}
},10000)
it('streams bounded UTF-8 output and silent heartbeats, then stops emitting after completion', async () => {
  const ws = fs.mkdtempSync(path.join(os.tmpdir(), 'command-progress-')), snapshots: import('../electron/command-runner').CommandProgress[] = []
  try {
    const file = path.join(ws, 'progress.cjs')
    fs.writeFileSync(file, "process.stdout.write('я'.repeat(6000));process.stderr.write('WARNING');setTimeout(()=>console.log('FINAL'),180)")
    const result = await withCommandRuntime({ signal: new AbortController().signal, onProgress: p => snapshots.push(p) }, () => runShellCommand(cmd(file), { cwd: ws, progressIntervalMs: 20 }))
    expect(result.code).toBe(0)
    expect(snapshots.filter(p => p.stderr === 'WARNING').length).toBeGreaterThan(1)
    expect(snapshots.every(p => p.stdout.length <= 4000 && p.stderr.length <= 4000)).toBe(true)
    expect(snapshots.at(-1)!.stdout).toContain('FINAL')
    expect(snapshots.at(-1)!.stdout).not.toContain('�')
    const count = snapshots.length; await new Promise(r => setTimeout(r, 60)); expect(snapshots).toHaveLength(count)
  } finally { fs.rmSync(ws, { recursive: true, force: true }) }
})
it('cancels from a progress observer and preserves partial output without claiming success', async () => {
  const ws = fs.mkdtempSync(path.join(os.tmpdir(), 'command-progress-cancel-')), controller = new AbortController()
  try {
    const file = path.join(ws, 'wait.cjs')
    fs.writeFileSync(file, "console.log('READY');setInterval(()=>{},1000)")
    const result = await withCommandRuntime({ signal: controller.signal, onProgress: p => { if (p.stdout.includes('READY')) controller.abort() } }, () => runShellCommand(cmd(file), { cwd: ws, progressIntervalMs: 20, timeoutMs: 3000 }))
    expect(result.canceled).toBe(true); expect(result.code).toBe(-1); expect(result.stdout).toContain('READY')
  } finally { controller.abort(); fs.rmSync(ws, { recursive: true, force: true }) }
})
it.skipIf(process.platform === 'win32')('does not silently report successful background work that cleanup had to terminate', async () => {
  const ws = fs.mkdtempSync(path.join(os.tmpdir(), 'command-background-'))
  try {
    const file = path.join(ws, 'background.cjs'), marker = path.join(ws, 'late')
    fs.writeFileSync(file, `setTimeout(()=>require('node:fs').writeFileSync(${JSON.stringify(marker)},'BAD'),900);setInterval(()=>{},1000)`)
    const result = await runShellCommand(`${cmd(file)} > /dev/null 2>&1 &`, { cwd: ws, timeoutMs: 3000 })
    expect(result.code).toBe(-1); expect(result.backgroundTerminated).toBe(true)
    expect(formatCommandResult(result)).toContain('Incomplete:')
    await new Promise(r => setTimeout(r, 1100)); expect(fs.existsSync(marker)).toBe(false)
  } finally { fs.rmSync(ws, { recursive: true, force: true }) }
})
