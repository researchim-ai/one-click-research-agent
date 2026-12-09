import { expect,it } from 'vitest'
import { effectiveContextSize } from '../electron/context-limit'
it('keeps the deployed student context budget after server calibration without overstating allocation',()=>{
 expect(effectiveContextSize(32768,16384)).toBe(16384)
 expect(effectiveContextSize(8192,16384)).toBe(8192)
 expect(effectiveContextSize(32768)).toBe(32768)
 for(const [actual,cap] of [[0,16384],[NaN,16384],[32768,0],[32768,1.5],[32768,NaN]])expect(()=>effectiveContextSize(actual,cap)).toThrow()
})
