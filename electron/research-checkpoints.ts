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
