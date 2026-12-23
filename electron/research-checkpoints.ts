import { OBSERVATION_MARKER } from './request-observations'

/** Checkpoint declarations apply to their own line/list, never the rest of a
 * task. In particular "checkpoints: none" must not capture a later "plan". */
export function hasPlanCheckpointRequest(messages: ReadonlyArray<{role:string;content?:string|null}>): boolean {
  for (const message of messages.slice(-12).reverse()) {
    if (message.role !== 'user' || typeof message.content !== 'string' || message.content.startsWith(OBSERVATION_MARKER)) continue
    const text=message.content.toLowerCase(),lines=text.split(/\r?\n/)
    let declaration:boolean|undefined
    for(let i=0;i<lines.length;i++) {
      const label=lines[i].match(/^\s*(?:user-review\s+)?checkpoints?(?:\s*\([^\n]*\))?\s*:\s*(.*)$/)
      if(!label)continue
      let values=label[1]
      if(!values.trim()) {
        const items:string[]=[]
        for(let j=i+1;j<lines.length&&/^\s*-\s/.test(lines[j]);j++)items.push(lines[j].replace(/^\s*-\s*/, '').split(':',1)[0])
        values=items.join('\n')
      }
      if(/\bnone\b|\bno checkpoints\b|\bнет\b/.test(values))declaration=false
      else if(/\bplan\b/.test(values))declaration=true
      else if(values.trim())declaration=false
    }
    if(declaration!==undefined)return declaration
    if(/останов(?:и|иться)[^\n.!?]*план|утверд(?:ить|ите)[^\n.!?]*план/.test(text))return true
  }
  return false
}

// Accept only a standalone count directive in the initial form. Ranges,
// examples, limits, and later user edits must stay under model/user control.
export function exactPlanSize(kickoff:string):number|undefined {
  const extra=kickoff.split('\nExtra directions: ')[1]?.split('\nRun this as a managed')[0]
  if (!extra) return
  const words=['','один','два','три','четыре','пять','шесть','семь','восемь','девять','десять']
  const english=['','one','two','three','four','five','six','seven','eight','nine','ten']
  const clauses=extra.toLowerCase().split(/[.!?;\n]/).map(s=>s.trim()).filter(s=>/подвопрос|sub[- ]?question/.test(s))
  if (clauses.length!==1) return
  // The form can request an experiment card alongside a fixed-size plan.
  // Only strip a separate deliverable, never a range or another question.
  const asksForIdeas=kickoff.split('\nExtra directions: ')[0].split('\n')
    .some(line=>line.startsWith('Requested outputs: ') && line.slice('Requested outputs: '.length).split(',').some(o=>o.trim()==='ideas'))
  const directive=asksForIdeas ? clauses[0].replace(/\s+(?:и\s+иде[яю]\s+(?:проверяемого\s+)?эксперимента|and\s+(?:an?\s+)?(?:testable\s+)?experiment\s+idea)$/u,'') : clauses[0]
  const count=directive.match(/^(?:(?:сформулируй|составь|задай|use|write)\s+)?(?:(?:ровно|exactly)\s+)?(\S+)\s+(?:подвопрос(?:а|ов)?|sub[- ]?questions?)$/)?.[1]
  if (!count) return
  const n=Math.max(words.indexOf(count),english.indexOf(count),/^(?:[1-9]|10)$/.test(count)?Number(count):0)
  return n || undefined
}
