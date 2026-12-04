import { it, expect } from 'vitest'
import { RESEARCH_PROFILES } from '../research-profiles'
import { BUILTIN_RESEARCH_SKILLS, loadResearchSkill } from '../electron/research-skills'
import { TOOL_DEFINITIONS } from '../electron/tools'
it('provides every default skill advertised by every domain profile using real tools',()=>{
  const ids=new Set(BUILTIN_RESEARCH_SKILLS.map(s=>s.id)),tools=new Set(TOOL_DEFINITIONS.map(t=>t.function.name))
  expect(ids.size).toBe(BUILTIN_RESEARCH_SKILLS.length)
  for(const p of RESEARCH_PROFILES)for(const id of p.defaultSkills){
    expect(ids.has(id),`${p.id}: ${id}`).toBe(true)
    expect(loadResearchSkill(id)).not.toMatch(/^Error:/)
  }
  for(const s of BUILTIN_RESEARCH_SKILLS)for(const tool of s.requiredTools)expect(tools.has(tool),`${s.id}: ${tool}`).toBe(true)
})
