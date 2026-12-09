import { expect, it } from 'vitest'
import { truncateFileReadContext } from '../electron/file-read-context'
const header='[solution.py] (79 lines) SHA256: '+'a'.repeat(64)
const observation='[Runtime observation_id: observation-1; tool: read_file]'
it('preserves contiguous complete lines and an actionable offset within the budget',()=>{
 const full=header+'\n'+Array.from({length:79},(_,i)=>`${i+1}|line ${i+1} ${'x'.repeat(35)}`).join('\n')+'\n\n'+observation
 const result=truncateFileReadContext(full,800)!
 expect(result.length).toBeLessThanOrEqual(800)
 const numbers=[...result.matchAll(/^(\d+)\|/gm)].map(m=>Number(m[1]))
 expect(numbers).toEqual(Array.from({length:numbers.length},(_,i)=>i+1))
 expect(result).toContain(`offset=${numbers.at(-1)!+1}`)
 expect(result).toContain(observation)
 expect(result).not.toContain('middle omitted')
})
it('does not silently skip a long partially displayed line',()=>{
 const result=truncateFileReadContext(header+'\n30|'+ 'x'.repeat(2000),600)!
 expect(result.length).toBeLessThanOrEqual(600)
 expect(result).toContain('line cut');expect(result).toContain('offset=30')
})
it('keeps continuation information when old head/tail output is compressed again',()=>{
 const result=truncateFileReadContext(header+'\n1|'+ 'x'.repeat(450)+'\n2|second\n\n… [middle omitted] …\n79|last',500)!
 expect(result).not.toContain('79|last')
 expect(result).toContain('Next unread line:')
 expect(truncateFileReadContext('Exit code: 0\n'+ 'x'.repeat(900),600)).toBeNull()
 expect(truncateFileReadContext(header+'\n1|short',600)).toBe(header+'\n1|short')
})
