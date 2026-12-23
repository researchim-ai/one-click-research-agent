import { it,expect,vi,beforeEach,afterEach } from 'vitest'
import fs from 'node:fs'
import path from 'node:path'
import os from 'node:os'
vi.mock('child_process',async original=>({...await original<any>(),execFileSync:vi.fn()}))
import { execFileSync } from 'child_process'
import { executeTool } from '../electron/tools'
import { ensureResearchRunSpec } from '../electron/research-workflow'
let ws:string
beforeEach(()=>{ws=fs.mkdtempSync(path.join(os.tmpdir(),'openalex-days-'));vi.mocked(execFileSync).mockReturnValue('{"results":[]}')})
afterEach(()=>{fs.rmSync(ws,{recursive:true,force:true});vi.clearAllMocks()})
it('sends exact publication dates to OpenAlex and keeps the managed month despite omitted/widened model bounds',()=>{
 const out='.research/run'
 ensureResearchRunSpec(ws,out,{requestedScreenParams:{fromDate:'2026-11-06',toDate:'2026-12-06',strictDateRange:true}})
 for(const extra of [{},{year_from:2020,year_to:2020,from_date:'2020-01-01',to_date:'2026-12-31'}]) {
  executeTool('search_openalex',{query:'reinforcement learning survey',output_dir:out,...extra},ws)
  const args=vi.mocked(execFileSync).mock.calls.at(-1)![1] as string[]
  expect(new URLSearchParams(args[2]).get('filter')).toBe('from_publication_date:2026-11-06,to_publication_date:2026-12-06')
 }
})
it('rejects reversed explicit dates without starting a network subprocess',()=>{
 expect(executeTool('search_openalex',{query:'survey',from_date:'2026-12-06',to_date:'2026-11-06'},ws)).toContain('from_date cannot be later')
 expect(execFileSync).not.toHaveBeenCalled()
})

it('lets a newly narrowed search run after a legacy year-wide query, then deduplicates equivalent omitted/explicit bounds',async()=>{
 const {researchSearchArguments,registerResearchSearch}=await import('../electron/research-workflow')
 const policy={fromDate:'2026-11-06',toDate:'2026-12-06',strictDateRange:true}
 const args={query:'reinforcement learning survey',year_from:2026,year_to:2026}
 const old=registerResearchSearch([],0,'search_openalex',args)
 const fresh=registerResearchSearch(old.signatures,0,'search_openalex',researchSearchArguments('search_openalex',args,policy))
 expect(fresh.duplicate).toBe(false)
 const duplicate=registerResearchSearch(fresh.signatures,0,'search_openalex',researchSearchArguments('search_openalex',{...args,from_date:policy.fromDate,to_date:policy.toDate},policy))
 expect(duplicate.duplicate).toBe(true)
})
it('limits full-text discovery to open PDFs without losing dates and uses the repository PDF',()=>{
 vi.mocked(execFileSync).mockReturnValue(JSON.stringify({results:[{display_name:'Paper',doi:'https://doi.org/10.1234/abc',best_oa_location:{pdf_url:'https://example.org/open.pdf'}}]}))
 const result=executeTool('search_openalex',{query:'quantization',open_pdf:true,from_date:'2025-01-01'},ws)
 const args=vi.mocked(execFileSync).mock.calls.at(-1)![1] as string[]
 expect(new URLSearchParams(args[2]).get('filter')).toBe('is_oa:true,has_pdf_url:true,from_publication_date:2025-01-01')
 expect(result).toContain('Open PDF: https://example.org/open.pdf')
})

it('respects long OpenAlex pauses and never counts a temporary service error as an empty result',()=>{
 const effect:import('../electron/context-projection').ResearchEffect={}
 vi.mocked(execFileSync).mockImplementationOnce(()=>{throw Object.assign(new Error('HTTP'),{stderr:'HTTP 429; retry in 240s'})})
 const start=Date.now()
 const result=executeTool('search_openalex',{query:'JEPA survey',output_dir:'.research/run',open_pdf:true},ws,undefined,effect)
 expect(result).toContain('HTTP 429')
 expect(effect.searchPause?.retryAt).toBeGreaterThanOrEqual(start+240000)
 const args=vi.mocked(execFileSync).mock.calls.at(-1)![1] as string[]
 expect(new URLSearchParams(args[2]).get('filter')).toContain('has_pdf_url:true')
 expect(()=>new Function(args[1])).not.toThrow()
})
