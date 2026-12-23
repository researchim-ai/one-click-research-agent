import { it, expect } from 'vitest'
import { spawnSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { arxivRequest } from '../electron/arxiv-request'

it('respects Retry-After across workers, retries once, and rejects invalid feeds', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'arxiv test-'))
  const invoke = (responses: [number, string?, string?][], elapsed=0) => {
    const script = `
      const url='https://example.invalid/'
      let now=1700000000000+${elapsed}
      Date.now=()=>now
      global.setTimeout=(fn,ms)=>{now+=ms;fn()}
      const queue=${JSON.stringify(responses)}
      global.fetch=async()=>{
        console.error('fetch at '+now)
        const [status,delay,text]=queue.shift()
        return new Response(text ?? '<feed></feed>',{status,headers:delay?{'Retry-After':delay}:{}})
      }
    ` + arxivRequest
    return spawnSync(process.execPath,['-e',script,'a','b','c','d','e',root],{encoding:'utf8',timeout:5000})
  }
  try {
    const limited=invoke([[429,'120']])
    expect(limited.status).toBe(1)
    expect(limited.stderr).toContain('HTTP 429; retry in 120s')
    const blocked=invoke([],10000)
    expect(blocked.stderr).toContain('retry in 110s')
    expect(blocked.stderr).not.toContain('fetch at')
    const ok=invoke([[429,new Date(1700000130000).toUTCString()],[200]],120000)
    expect(ok.stdout).toBe('<feed></feed>')
    expect(ok.stderr).toContain('fetch at 1700000130000')
    const invalid=invoke([[200,'','<html>busy</html>']],140000)
    expect(invalid.stderr).toContain('Invalid arXiv Atom feed')
    const twice=invoke([[429],[429]],150000)
    expect(twice.stderr.match(/fetch at/g)).toHaveLength(2)
    expect(twice.stderr).toContain('retry in 60s')
    expect(fs.existsSync(path.join(root,'arxiv-api.lock'))).toBe(false)
  } finally { fs.rmSync(root,{recursive:true,force:true}) }
},20000)

it('managed batches yield immediately to another provider and share timeout cooldowns',()=>{
  const root=fs.mkdtempSync(path.join(os.tmpdir(),'oca-arxiv-'))
  const invoke=(now:number,body:string)=>spawnSync(process.execPath,['-e',`
    const url='https://example.invalid/'
    Date.now=()=>${now}
    global.fetch=async()=>{ console.error('network'); ${body} }
  `+arxivRequest,'a','b','c','d','e',root,'managed'],{encoding:'utf8',timeout:4000})
  try {
    const first=invoke(100000,"return new Response('',{status:429,headers:{'Retry-After':'75'}})")
    expect(first.stderr.match(/network/g)).toHaveLength(1)
    expect(first.stderr).toContain('retry in 75s')
    expect(invoke(130000,"throw Error('unexpected')").stderr).not.toContain('network')
    expect(invoke(175000,"throw new DOMException('timeout','TimeoutError')").stderr).toContain('request timed out')
    expect(invoke(180000,"throw Error('unexpected')").stderr).not.toContain('network')
    expect(invoke(206000,"return new Response('<feed></feed>')").stdout).toBe('<feed></feed>')
  } finally { fs.rmSync(root,{recursive:true,force:true}) }
},25000)
