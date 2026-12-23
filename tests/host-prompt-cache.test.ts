import {it,expect} from 'vitest'
import {hostPromptCacheMb} from '../electron/inference-options'
it('caps prefix RAM snapshots to a small fraction of actual available host memory',()=>{
 expect(hostPromptCacheMb(10240)).toBe(512)
 expect(hostPromptCacheMb(4096)).toBe(128)
 expect(hostPromptCacheMb(50000)).toBe(1024)
 for(const ram of [0,-1,NaN,Infinity])expect(hostPromptCacheMb(ram)).toBe(0)
})
it('fits long hybrid snapshots on roomy hosts without raising the laptop RAM budget',()=>{
 expect(hostPromptCacheMb(50000,131072)).toBe(2432)
 expect(hostPromptCacheMb(100000,262144)).toBe(4096)
 expect(hostPromptCacheMb(10240,131072)).toBe(512)
 expect(hostPromptCacheMb(0,262144)).toBe(0)
})
