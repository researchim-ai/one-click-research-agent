import { isFullTextRead, uniqueCorpusWorks, type CorpusEntry } from './corpus'
import { corpusReviewExcerpt, type EvidenceClaim } from './evidence'

// Lexical retrieval only. Passages are untrusted leads, never evidence until
// the agent records a claim and provenance + independent review both pass.
export function questionPassages(ws:string, question:string, query:string, sources:CorpusEntry[], ledger:EvidenceClaim[]) {
  const tokens=(text:string)=>text.normalize('NFKC').toLowerCase().match(/[\p{L}\p{N}]{3,}/gu)??[]
  const normalize=(w:string)=>/^[a-z]{4,}s$/.test(w) && !w.endsWith('ss') ? w.slice(0,-1) : w
  const terms=new Set(tokens(query).map(normalize))
  const acronyms=query.match(/\b[A-Z]{3,6}\b/g)??[]
  const versioned=query.toLowerCase().match(/[\p{L}][\p{L}-]+ ?\d+(?:\.\d+)?/gu)??[]
  if(terms.size<2) return []
  const rows=ledger.filter(e=>(e.planItemId||e.topic)===question)
  const cited=new Set(rows.filter(e=>e.status==='supported'&&!e.deferredReason).flatMap(e=>e.corpusIds??[]))
  // A paper can contain multiple separate experiments. Prefer uncited
  // papers within each group, but do not throw away the rest of the text.
  const priority=(e:CorpusEntry)=>2*Number(!!e.subQuestions?.includes(question))-Number(cited.has(e.id))
  const candidates=uniqueCorpusWorks(sources.filter(e=>e.screeningStatus==='selected' && e.pinnedStatus!=='rejected' &&
    isFullTextRead(e)).sort((a,b)=>priority(b)-priority(a)))
  const options=[]
  for(const entry of candidates.slice(0,16)) {
    const body=corpusReviewExcerpt(ws,entry,240000).replace(/^[\s\S]{0,2000}?\r?\n---\r?\n/,'')
    const previous=rows.filter(e=>e.corpusIds?.includes(entry.id)&&e.quote).map(e=>e.quote!.replace(/\s+/g,' ').trim())
    // Preserve contiguous source spans. Never join separate matching sentences.
    // References can precede the experimental appendices. Resume only on
    // an explicit appendix heading, never on a subsection of the bibliography.
    let bibliography=false
    let heading=new Set<string>()
    const windows=body.split(/\n\s*\n|\n(?=#{1,6} )/).flatMap(paragraph=>{
      const section=paragraph.match(/^#{1,6}[ \t]+(?:\d+[. \t]*)?([^\n]+)/)?.[1]
      if(section) {
        if (/^(?:references|bibliography)\b/i.test(section)) bibliography=true
        if (/^(?:appendix|appendices|supplementary (?:material|results))\b/i.test(section)) bibliography=false
        heading=new Set(tokens(section).map(normalize))
        paragraph=paragraph.replace(/^[^\n]*\n?/,'')
      }
      if (bibliography) return []
      const text=paragraph.replace(/\s+/g,' ').trim()
      if (/https?:\/\/(?:dx\.)?doi\.org\//i.test(text) || /^\[?\d+\]?\s+.*arXiv preprint/i.test(text)) return []
      if ((text.slice(0,200).match(/, [A-Z]\./g)?.length??0)>=3) return []
      const spans=[]
      for(let pos=0;pos<text.length;pos+=600) {
        const raw=text.slice(pos,pos+900)
        const span=pos ? raw.slice(Math.max(0,raw.indexOf(' ')+1)) : raw
        if(span.length>=100 && !previous.some(q=>q && (span.includes(q.slice(0,90)) || q.includes(span)))) spans.push({span,heading})
        if(pos+900>=text.length) break
      }
      return spans
    })
    // Retrieve spelled-out terms such as "supervised fine-tuning" for
    // "SFT" only if the abbreviation also occurs in the same paper.
    const expansions=acronyms.filter(a=>new RegExp('\\b'+a+'\\b').test(body)).map(a=>({
      token:a.toLowerCase(), pattern:new RegExp('\\b'+[...a].map(c=>c+'[a-z]+').join('[ -]')+'\\b','gi')
    }))
    const matches=windows.map(({span})=>{
      const text=span.replace(/\]\([^)]*\)/g,']')
      const words=tokens(text).map(normalize).filter(w=>terms.has(w))
      for (const {token,pattern} of expansions)
        for(const phrase of text.match(pattern)??[]) if(phrase.includes('-')) words.push(token)
      return words
    })
    const hits=matches.map(words=>new Set(words))
    const frequency=new Map<string,number>()
    for(const set of hits) for(const term of set) frequency.set(term,(frequency.get(term)??0)+1)
    let best=-1,score=0
    hits.forEach((set,i)=>{
      if(set.size<2) return
      let value=0
      const {span,heading}=windows[i]
      for(const term of set) {
        const count=matches[i].filter(w=>w===term).length
        const weight=1+(count-1)/(count+1)
        value+=weight*Math.log(1+windows.length/frequency.get(term)!)*(heading.has(term)?2:1)
      }
      if(versioned.some(v=>span.toLowerCase().includes(v))) value*=2
      if(versioned.some(v=>entry.title.toLowerCase().includes(v))) value*=1.6
      if(entry.subQuestions?.includes(question)) value*=1.5
      if(cited.has(entry.id)) value*=0.85
      value/=Math.sqrt(1+span.length/600)
      if(value>score){best=i;score=value}
    })
    if(best>=0) options.push({score,corpus_id:entry.id,path:entry.localPath,title:entry.title,passage:windows[best].span})
  }
  return options.sort((a,b)=>b.score-a.score).slice(0,3).map(({score,...item})=>item)
}
