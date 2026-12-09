import {it,expect} from 'vitest'
import {hostPromptCacheMb} from '../electron/inference-options'
it('caps prefix RAM snapshots to a small fraction of actual available host memory',()=>{
 expect(hostPromptCacheMb(10240)).toBe(512)
 expect(hostPromptCacheMb(4096)).toBe(128)
 expect(hostPromptCacheMb(50000)).toBe(1024)
 for(const ram of [0,-1,NaN,Infinity])expect(hostPromptCacheMb(ram)).toBe(0)
})
