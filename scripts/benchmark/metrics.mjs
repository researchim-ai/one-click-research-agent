export function metrics(result, log) {
  const turns = log.split('\n').flatMap(line=>{
    try { return [JSON.parse(line.split('[INFERENCE] ')[1])] } catch { return [] }
  })
  const seen=new Set()
  let repeats=0
  for (const {name,args} of result.toolCalls??[]) {
    const key=JSON.stringify([name,Object.entries(args??{}).sort(([a],[b])=>a.localeCompare(b))])
    if(seen.has(key))repeats++
    seen.add(key)
  }
  function sum(field) {
    const vals=turns.map(field)
    return vals.length && vals.every(Number.isFinite) ? vals.reduce((a,b)=>a+b,0) : null
  }
  return {elapsedMs:result.elapsedMs, requests:turns.length, tools:result.toolCalls?.length??0,repeats,
    toolErrors:result.toolResults?.filter(t=>t.isError||/^Error:/.test(t.result)).length??0,
    promptTokens:sum(t=>t.usage?.prompt_tokens),generatedTokens:sum(t=>t.usage?.completion_tokens),
    freshTokens:sum(t=>t.timings?.prompt_n), cachedTokens:sum(t=>t.timings?.cache_n),
    promptMs:sum(t=>t.timings?.prompt_ms),decodeMs:sum(t=>t.timings?.predicted_ms)}
}

export function summarize(rows) {
  const times = rows.map(r=>r.elapsedMs).filter(Number.isFinite).sort((a,b)=>a-b)
  const quantile = p => times[Math.ceil(p*times.length)-1]??null
  const total = field => rows.every(r=>Number.isFinite(r[field])) ? rows.reduce((a,r)=>a+r[field],0) : null
  const middle = Math.floor(times.length / 2)
  const medianMs = times.length === 0 ? null : times.length % 2 ? times[middle] : (times[middle-1]+times[middle])/2
  return {count:rows.length,passed:rows.filter(r=>r.passed).length,medianMs,p95Ms:quantile(.95),
    elapsedMs:total('elapsedMs'),promptTokens:total('promptTokens'),generatedTokens:total('generatedTokens'),
    freshTokens:total('freshTokens'),repeats:total('repeats'),toolErrors:total('toolErrors')}
}
