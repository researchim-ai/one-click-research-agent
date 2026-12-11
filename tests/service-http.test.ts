import { it,expect,vi,afterEach } from 'vitest'
import http from 'node:http'
import { createRequire } from 'node:module'
import { directLoopbackFetch,serviceFetch,isLoopbackHttp,localHttpGetSnippet } from '../electron/service-http'
afterEach(()=>vi.unstubAllGlobals())
const failedConnect=()=>new TypeError('fetch failed',{cause:Object.assign(new Error('connect UNKNOWN'),{syscall:'connect',code:'UNKNOWN'})})
async function fixture(handler:http.RequestListener,run:(base:string)=>Promise<void>){
 const server=http.createServer(handler)
 await new Promise<void>(r=>server.listen(0,'127.0.0.1',r))
 try{await run(`http://127.0.0.1:${(server.address() as any).port}`)}finally{server.closeAllConnections();await new Promise<void>(r=>server.close(()=>r()))}
}
it('recovers a failed loopback connection with streamed POST content and headers, exactly once',async()=>{
 let calls=0
 vi.stubGlobal('fetch',vi.fn(async()=>{throw failedConnect()}))
 await fixture((req,res)=>{calls++;expect(req.headers['x-instance']).toBe('owned');let body='';req.on('data',c=>body+=c);req.on('end',()=>{expect(JSON.parse(body)).toEqual({prompt:'test'});res.writeHead(200,{'content-type':'text/event-stream'});res.write('data: first\n\n');setTimeout(()=>res.end('data: second\n\n'),20)})},async base=>{
  const response=await serviceFetch(base+'/v1/chat/completions',{method:'POST',headers:{'X-Instance':'owned','Content-Type':'application/json'},body:JSON.stringify({prompt:'test'})})
  expect(response.status).toBe(200);expect(await response.text()).toBe('data: first\n\ndata: second\n\n');expect(calls).toBe(1)
 })
})
it('uses direct local HTTP in Electron even when fetch fails without connection metadata',async()=>{
 const descriptor=Object.getOwnPropertyDescriptor(process.versions,'electron')
 Object.defineProperty(process.versions,'electron',{configurable:true,value:'desktop-fixture'})
 const fetcher=vi.fn(async()=>{throw new TypeError('fetch failed')});vi.stubGlobal('fetch',fetcher)
 let calls=0
 try{
  await fixture((req,res)=>{
   calls++;expect(req.method).toBe('POST');let body=''
   req.on('data',chunk=>body+=chunk);req.on('end',()=>{
    expect(JSON.parse(body)).toEqual({message:'Привет'})
    res.setHeader('content-type','text/event-stream');res.write('data: first\n\n');setTimeout(()=>res.end('data: second\n\n'),10)
   })
  },async base=>{
   const response=await serviceFetch(base+'/v1/chat/completions',{method:'POST',body:JSON.stringify({message:'Привет'})})
   expect(await response.text()).toBe('data: first\n\ndata: second\n\n')
  })
  expect(calls).toBe(1);expect(fetcher).not.toHaveBeenCalled()
 }finally{if(descriptor)Object.defineProperty(process.versions,'electron',descriptor);else delete (process.versions as any).electron}
})
it('rejects direct local redirects without following or replaying a POST',async()=>{
 let calls=0
 await fixture((_req,res)=>{calls++;res.writeHead(307,{Location:'http://127.0.0.1:1/unreachable'});res.end()},async base=>{
  await expect(directLoopbackFetch(base,{method:'POST',body:'{}'})).rejects.toThrow('redirects')
  expect(calls).toBe(1)
 })
})
it('does not retry HTTP errors or requests that may already have reached the server',async()=>{
 for(const failure of [new TypeError('body interrupted',{cause:{syscall:'read',code:'ECONNRESET'}}),new Error('fetch failed')]){
  vi.stubGlobal('fetch',vi.fn(async()=>{throw failure}))
  await expect(serviceFetch('http://127.0.0.1:1',{method:'POST',body:'{}'})).rejects.toBe(failure)
 }
 const response=new Response('loading',{status:503}),fetcher=vi.fn(async()=>response);vi.stubGlobal('fetch',fetcher)
 expect(await serviceFetch('http://127.0.0.1:1')).toBe(response);expect(fetcher).toHaveBeenCalledTimes(1)
})
it('keeps remote requests on their original transport and rejects direct remote HTTP',async()=>{
 const failure=failedConnect();vi.stubGlobal('fetch',vi.fn(async()=>{throw failure}))
 await expect(serviceFetch('https://example.invalid')).rejects.toBe(failure)
 await expect(directLoopbackFetch('http://example.invalid')).rejects.toThrow('loopback')
 expect(isLoopbackHttp('http://127.0.0.1.example.invalid')).toBe(false)
})
it('does not follow a local POST redirect or replay a request after it was accepted',async()=>{
 let calls=0
 await fixture((_req,res)=>{calls++;res.writeHead(302,{Location:'http://127.0.0.1:1/unreachable'});res.end()},async base=>{
  await expect(serviceFetch(base,{method:'POST',body:'{}'})).rejects.toThrow()
  expect(calls).toBe(1)
 })
})
it('cancels the actual direct response stream after headers',async()=>{
 await fixture((_req,res)=>{res.writeHead(200);res.write('first')},async base=>{
  const controller=new AbortController(),response=await directLoopbackFetch(base,{signal:controller.signal}),body=response.text()
  controller.abort();await expect(body).rejects.toThrow()
 })
})
it('uses working direct loopback HTTP in the self-contained search subprocess snippet',async()=>{
 const fetcher=vi.fn(async()=>{throw failedConnect()});vi.stubGlobal('fetch',fetcher)
 const get=new Function('require',localHttpGetSnippet()+'; return __serviceGet')(createRequire(import.meta.url))
 await fixture((_req,res)=>{res.setHeader('content-type','application/json');res.end('{"results":[{"url":"https://example.org/"}]}')},async base=>{
  const response=await get(base,{signal:AbortSignal.timeout(2000)})
  expect(response.ok).toBe(true);expect(JSON.parse(await response.text()).results).toHaveLength(1);expect(fetcher).not.toHaveBeenCalled()
 })
 await expect(get('https://example.invalid',{})).rejects.toThrow('fetch failed');expect(fetcher).toHaveBeenCalledTimes(1)
})
