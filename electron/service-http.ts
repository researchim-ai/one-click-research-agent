import http from 'node:http'
import { Readable } from 'node:stream'

/** Local services never need a proxy. Restrict the alternative transport to
 * literal loopback HTTP; remote endpoints retain the caller's fetch behavior. */
export function isLoopbackHttp(url:string):boolean {
  try { const u=new URL(url);return u.protocol==='http:'&&['127.0.0.1','[::1]','localhost'].includes(u.hostname)&&!u.username&&!u.password } catch { return false }
}
export function directLoopbackFetch(url:string,init:RequestInit={}):Promise<Response> {
  if(!isLoopbackHttp(url))return Promise.reject(new Error('Direct service HTTP requires a loopback URL'))
  if(init.body!=null&&typeof init.body!=='string')return Promise.reject(new Error('Local service request body must be a string'))
  return new Promise((resolve,reject)=>{
    const request=http.request(url,{method:init.method??'GET',headers:Object.fromEntries(new Headers(init.headers).entries()),signal:init.signal??undefined,agent:false},incoming=>{
      const headers=new Headers()
      for(const [key,value] of Object.entries(incoming.headers))if(value!==undefined)for(const item of Array.isArray(value)?value:[value])headers.append(key,item)
      const status=incoming.statusCode??500
      if([301,302,303,307,308].includes(status)&&incoming.headers.location){
        incoming.resume();reject(new TypeError('Local service redirects are not allowed'));return
      }
      if(init.method==='HEAD'||[204,205,304].includes(status)){incoming.resume();resolve(new Response(null,{status,headers}));return}
      const stream=Readable.toWeb(incoming) as ReadableStream<Uint8Array>
      resolve(new Response(stream,{status,headers}))
    })
    request.once('error',reject)
    request.end(init.body??undefined)
  })
}
function connectionNeverEstablished(error:any):boolean {
  const seen=new Set<unknown>()
  for(let value=error;value&&!seen.has(value);value=value.cause){
    seen.add(value)
    if(value.syscall==='connect'||value.syscall==='getaddrinfo')return true
    if(Array.isArray(value.errors)&&value.errors.length&&value.errors.every(connectionNeverEstablished))return true
  }
  return false
}
/** Retry only a failed connection, never a request whose body may have reached
 * the model. Streaming, aborts and HTTP error responses remain intact. */
export async function serviceFetch(url:string,init:RequestInit={}):Promise<Response> {
  const local=isLoopbackHttp(url)
  // The desktop main process and agent workers must use the same direct local
  // transport. Electron's fetch/proxy handling must not decide whether a local
  // model is reachable. Start directly; never replay an accepted inference POST.
  if(local&&process.versions.electron)return directLoopbackFetch(url,init)
  // A followed redirect could already have executed a POST before a later
  // connection fails. Local RPCs must never redirect into a retryable request.
  try { return await fetch(url,local?{...init,redirect:'error'}:init) }
  catch(error) {
    if(!local||init.signal?.aborted||!connectionNeverEstablished(error))throw error
    return directLoopbackFetch(url,init)
  }
}

/** Buffered GET counterpart for the isolated Node scripts used by search tools.
 * It must be self-contained: those scripts cannot import the desktop bundle. */
export function localHttpGetSnippet():string {
  return `async function __serviceGet(url, init) {
  const parsed = new URL(url)
  if (parsed.protocol !== 'http:' || !['127.0.0.1', '[::1]', 'localhost'].includes(parsed.hostname) || parsed.username || parsed.password) return fetch(url, init)
  return new Promise((resolve, reject) => {
    const request = require('node:http').get(url, { headers: init.headers, signal: init.signal, agent: false }, response => {
      const chunks = []; let size = 0
      response.on('data', chunk => {
        size += chunk.length
        if (size > 16 * 1024 * 1024) { response.destroy(new Error('Local response size limit exceeded')); return }
        chunks.push(chunk)
      })
      response.once('error', reject)
      response.once('end', () => resolve({ ok: response.statusCode >= 200 && response.statusCode < 300, status: response.statusCode, url, text: async () => Buffer.concat(chunks).toString('utf8') }))
    })
    request.once('error', reject)
  })
}`
}
