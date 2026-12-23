import { serviceFetch } from './service-http'
/** One small inference validates the chat path after loading. It is not a
 * throughput benchmark, quality evaluation, or permission to enlarge context. */
export async function checkServingResponse(baseUrl:string,signal?:AbortSignal) {
  const started=Date.now()
  // The first decode can page cold MoE weights from disk after /health succeeds.
  const timeout = AbortSignal.timeout(120_000)
  const response=await serviceFetch(baseUrl.replace(/\/$/,'')+'/v1/chat/completions',{
    method:'POST',headers:{'Content-Type':'application/json'},
    signal:signal ? AbortSignal.any([signal,timeout]) : timeout,
    body:JSON.stringify({messages:[{role:'user',content:'Reply briefly: OK.'}],max_tokens:8,temperature:0,stream:false,chat_template_kwargs:{enable_thinking:false}}),
  })
  if(!response.ok)throw new Error(`Model startup check failed: HTTP ${response.status}: ${(await response.text()).slice(0,400)}`)
  const body=await response.json(),message=body.choices?.[0]?.message
  if(!message || !(String(message.content??'').trim() || String(message.reasoning_content??'').trim()))throw new Error('Model startup check returned no generated text')
  return {status:'passed' as const,checkedAt:new Date().toISOString(),elapsedMs:Date.now()-started,
    outputTokens:Number.isFinite(body.usage?.completion_tokens)?body.usage.completion_tokens:null}
}
