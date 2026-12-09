/** Do not promote malformed provider redirects into research sources. In
 * particular URL('http:///go/...') would silently invent the host "go". */
export function normalizeSearxngResults(value:unknown,limit:number):Record<string,any>[] {
  if(!Array.isArray(value))return []
  const found:Record<string,any>[]=[],seen=new Set<string>()
  for(const entry of value){
    if(!entry||typeof entry!=='object')continue
    const raw=String(entry.url??entry.link??'').trim()
    if(!/^https?:\/\/[^/\s?#]+(?:[/?#]|$)/i.test(raw)||/[\s\u0000-\u001f]/.test(raw))continue
    try{
      const url=new URL(raw)
      if(!url.hostname||url.username||url.password)continue
      url.hash=''
      if(seen.has(url.href))continue
      seen.add(url.href);found.push({...entry,url:url.href})
      if(found.length>=Math.max(1,limit))break
    }catch{}
  }
  return found
}
