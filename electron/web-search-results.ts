// Providers sometimes drop the site operator entirely. Enforce it on parsed
// URLs, before limiting results, including queries scoped to a project path.
function siteFilter(query: string) {
  const sites: { exclude: boolean; host: string; path: string }[] = []
  for (const match of query.matchAll(/(?:^|[\s(])(-?)site:(?:https?:\/\/)?([^\s)"']+)/gi)) {
    try {
      const url = new URL('https://' + match[2])
      if (url.username || url.password || !url.hostname) continue
      sites.push({ exclude: match[1] === '-', host: url.hostname.replace(/\.$/, ''), path: url.pathname.replace(/\/$/, '') })
    } catch { continue }
  }
  const include = sites.filter(site => !site.exclude)
  const exclude = sites.filter(site => site.exclude)
  return (url: URL) => {
    const host = url.hostname.replace(/\.$/, '')
    const matches = (site: typeof sites[number]) => (host === site.host || host.endsWith('.' + site.host))
      && (url.pathname === site.path || url.pathname.startsWith(site.path + '/'))
    return !exclude.some(matches) && (!include.length || include.some(matches))
  }
}

/** Do not promote malformed provider redirects into research sources. In
 * particular URL('http:///go/...') would silently invent the host "go". */
export function normalizeSearxngResults(value:unknown,limit:number,query = ''):Record<string,any>[] {
  if(!Array.isArray(value))return []
  const accepts = siteFilter(query)
  const found:Record<string,any>[]=[],seen=new Set<string>()
  for(const entry of value){
    if(!entry||typeof entry!=='object')continue
    const raw=String(entry.url??entry.link??'').trim()
    if(!/^https?:\/\/[^/\s?#]+(?:[/?#]|$)/i.test(raw)||/[\s\u0000-\u001f]/.test(raw))continue
    try{
      const url=new URL(raw)
      if(!url.hostname||url.username||url.password||!accepts(url))continue
      url.hash=''
      if(seen.has(url.href))continue
      seen.add(url.href);found.push({...entry,url:url.href})
      if(found.length>=Math.max(1,limit))break
    }catch{}
  }
  return found
}
