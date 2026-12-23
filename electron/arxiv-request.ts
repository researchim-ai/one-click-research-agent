// Runs in the existing Node subprocess. Desktop workers share the same data
// directory, so concurrent projects must also share one connection and cooldown.
export const arxivRequest = `
const fs = require('node:fs')
const path = require('node:path')
const root = process.argv[6]
const lock = path.join(root, 'arxiv-api.lock')
const state = path.join(root, 'arxiv-api-next')
const wait = ms => new Promise(resolve => setTimeout(resolve, ms))
const managed = process.argv[7] === 'managed'
const deadline = Date.now() + (managed ? 15000 : 44000)
function retryDelay(value) {
  if (!value) return 0
  const ms = /^\\d+$/.test(value) ? Number(value)*1000 : Date.parse(value)-Date.now()
  return Number.isFinite(ms) ? Math.max(ms,0) : 0
}
async function query() {
  fs.mkdirSync(root,{recursive:true})
  const until = Date.now()+5000
  for (;;) {
    try { fs.mkdirSync(lock); break } catch (e) {
      if (e.code !== 'EEXIST') throw e
      const st = fs.statSync(lock,{throwIfNoEntry:false})
      if (st && Date.now()-st.mtimeMs > 60000) {
        try { fs.rmdirSync(lock); continue } catch (err) { if (err.code !== 'ENOENT') throw err }
      }
      if (Date.now() >= until) throw Error('arXiv API busy in another project')
      await wait(200)
    }
  }
  try {
    let next = 0
    try { next = Number(fs.readFileSync(state,'utf8')) } catch(e) { if(e.code !== 'ENOENT') throw e }
    const delay = next-Date.now()
    if (delay > 3200) throw Error('arXiv cooldown after HTTP 429; retry in '+Math.ceil(delay/1000)+'s')
    if (delay > 0) await wait(delay)
    for (let attempt=0;attempt<2;attempt++) {
      fs.writeFileSync(state,String(Date.now()+(attempt ? 60000 : 3100)))
      const res = await fetch(url,{
        headers:{'User-Agent':'one-click-research-agent (+https://github.com/researchim-ai/one-click-research-agent)'},
        signal:AbortSignal.timeout(Math.max(1,Math.min(30000,deadline-Date.now())))
      })
      if (res.status === 429) {
        const pause = Math.max(attempt ? 60000 : 6000,retryDelay(res.headers.get('retry-after')))
        const retry = !managed && !attempt && Date.now()+pause+15000 < deadline
        const cooldown = retry ? pause : Math.max(60000,pause)
        fs.writeFileSync(state,String(Date.now()+cooldown))
        await res.body?.cancel()
        if (!retry) throw Error('HTTP 429; retry in '+Math.ceil(cooldown/1000)+'s')
        await wait(pause)
        continue
      }
      fs.writeFileSync(state,String(Date.now()+3100))
      if (!res.ok) throw Error('HTTP '+res.status)
      const xml = await res.text()
      if (!/<feed\\b/i.test(xml) || !/<\\/feed>/i.test(xml)) throw Error('Invalid arXiv Atom feed')
      return xml
    }
  } catch (err) {
    // Don't spend a full network timeout on every query in a model batch.
    // Preserve a longer provider-specified pause, including across projects.
    if (managed && (err.name==='TimeoutError' || err.message==='fetch failed' || /^HTTP 5/.test(err.message))) {
      const current = fs.existsSync(state) ? Number(fs.readFileSync(state,'utf8')) : 0
      fs.writeFileSync(state,String(Math.max(current || 0,Date.now()+30000)))
    }
    throw err
  } finally { fs.rmdirSync(lock) }
}
query().then(xml=>process.stdout.write(xml)).catch(e=>{
  console.error(e.name==='TimeoutError'?'request timed out':e.message)
  process.exitCode=1
})
`
