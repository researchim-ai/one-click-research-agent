// Rebuild datasets from recorded episodes without inventing teacher actions.
import fs from 'node:fs'
import path from 'node:path'
import { createHash } from 'node:crypto'
import { assessTrajectory } from './data.mjs'
const sources=[];let output,category='clean_verified',allowLegacy=false
for(let i=2;i<process.argv.length;i++){
 const flag=process.argv[i]
 if(flag==='--source')sources.push(path.resolve(process.argv[++i]))
 else if(flag==='--output')output=path.resolve(process.argv[++i])
 else if(flag==='--category')category=process.argv[++i]
 else if(flag==='--allow-legacy')allowLegacy=true
 else throw Error('Unknown option: '+flag)
}
if(!sources.length||!output||!['clean_verified','recovery','all'].includes(category))throw Error('Usage: --source DIR [--source DIR] --output FRESH_DIR [--category clean_verified|recovery|all] [--allow-legacy]')
if(fs.existsSync(output))throw Error('Use a fresh output directory')
fs.mkdirSync(output,{recursive:true})
const sha256=value=>createHash('sha256').update(value).digest('hex')
const episodes=[],seen=new Set(),counts={train:0,validation:0,selected_episodes:0,excluded_targets:0,categories:{},reasons:{}}
for(const source of sources){
 const collection=JSON.parse(fs.readFileSync(path.join(source,'collection.json'),'utf8'))
 for(const entry of collection.outcomes){
  if(path.basename(entry.id)!==entry.id||!['train','validation','test'].includes(entry.split))throw Error('Invalid episode identifier/split')
  if(entry.split==='test')throw Error('Blind test trajectories cannot enter training datasets')
  const dir=path.join(source,entry.id),trajectory=JSON.parse(fs.readFileSync(path.join(dir,'trajectory.json'),'utf8'))
  let requests=trajectory.requests
  const legacy=!trajectory.provenance
  if(legacy&&trajectory.receipt.repaired){
   // Old captures overwrote the initial segment after repair. Restore only real
   // recorded actions from disk, never a fabricated successful history.
   const initial=JSON.parse(fs.readFileSync(path.join(dir,'initial-trajectory.json'),'utf8'))
   requests=[...initial.requests.map(r=>({...r,phase:'initial'})),...requests.map(r=>({...r,phase:'repair'}))]
  }
  const caseFile=path.join(dir,'case.json'),caseBytes=fs.existsSync(caseFile)?fs.readFileSync(caseFile):null
  const fixture=caseBytes?JSON.parse(caseBytes):null
  const quality=assessTrajectory(requests,trajectory.receipt,{coding:!!fixture?.files&&fixture?.kind!=='direct-answer'})
  if(legacy&&!allowLegacy){quality.eligible=false;quality.reasons.push('missing_capture_provenance')}
  if(!allowLegacy&&trajectory.provenance?.captureIsolation!=='request_scoped_v1'){quality.eligible=false;quality.reasons.push('unsafe_capture_protocol')}
  if(!allowLegacy&&trajectory.provenance?.reviewUrl&&trajectory.provenance.reviewProtocol!=='private_json_v2'){quality.eligible=false;quality.reasons.push('unsafe_review_protocol')}
  if(entry.split==='validation'&&trajectory.receipt.repaired){quality.eligible=false;quality.reasons.push('oracle_feedback_in_validation')}
  const key=entry.split+'/'+entry.id
  if(seen.has(key)){quality.eligible=false;quality.reasons.push('duplicate_episode_id')}
  const selected=entry.accepted&&quality.eligible&&(category==='all'||category===quality.category)
  if(selected)seen.add(key)
  counts.categories[quality.category]=(counts.categories[quality.category]??0)+1
  for(const reason of quality.reasons)counts.reasons[reason]=(counts.reasons[reason]??0)+1
  const provenance={...(trajectory.provenance??{}),source,teacher:collection.teacher,legacyCapture:legacy,caseSha256:caseBytes?sha256(caseBytes):null,oracleFeedback:!!trajectory.receipt.repaired,priorCollectionFault:collection.fault??null}
  episodes.push({episode_id:entry.id,family:entry.family,split:entry.split,selected,quality,provenance})
  if(!selected)continue
  counts.selected_episodes++;counts.excluded_targets+=requests.length-quality.targetIndices.length
  for(const i of quality.targetIndices){
   const request=requests[i]
   fs.appendFileSync(path.join(output,entry.split+'.jsonl'),JSON.stringify({episode_id:entry.id,family:entry.family,split:entry.split,category:quality.category,mask_reasoning:!!request.mask_reasoning,provenance:{...provenance,phase:request.phase??'unknown',reviewDecision:request.reviewDecision??null},messages:[...request.messages,request.message],tools:request.tools??[]})+'\n')
   counts[entry.split]++
  }
 }
}
fs.writeFileSync(path.join(output,'episodes.jsonl'),episodes.map(x=>JSON.stringify(x)).join('\n')+'\n')
fs.writeFileSync(path.join(output,'curation.json'),JSON.stringify({policy:'verified_trajectory_v3',category,allowLegacy,sources,counts,limitation:'Mechanical admission checks are necessary, not proof of semantic quality. Rows are turns, not independent tasks.'},null,2)+'\n')
console.log(JSON.stringify(counts))
