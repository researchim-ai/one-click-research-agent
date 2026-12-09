import { it, expect, vi } from 'vitest'
import { ToolRegistry } from '../electron/tool-registry'

const definitions = [{ type: 'function', function: { name: 'write', parameters: {
  type: 'object', properties: { path: { type: 'string' }, limit: { type: 'integer', minimum: 1, maximum: 10 },
    mode: { type: 'string', enum: ['read', 'write'] } }, required: ['path', 'limit', 'mode'], additionalProperties: false,
} } }]

it('rejects invalid tool requests before any side effects without changing arguments', async () => {
  const registry = new ToolRegistry(definitions), action = vi.fn(() => 'written')
  for (const args of [null, [], { path: 'a', limit: '5', mode: 'write' },
    { path: 'a', limit: 11, mode: 'write' }, { path: 'a', limit: 5 },
    { path: 'a', limit: 5, mode: 'destroy' }, { path: 'a', limit: 5, mode: 'write', extra: true }]) {
    const before = JSON.stringify(args)
    expect(await registry.execute('write', args, action)).toMatchObject({ isError: true, errorCode: 'invalid_arguments' })
    expect(JSON.stringify(args)).toBe(before)
  }
  expect(await registry.execute('unknown', {}, action)).toMatchObject({ errorCode: 'unknown_tool' })
  expect(action).not.toHaveBeenCalled()
  expect(await registry.execute('write', { path: 'a', limit: 5, mode: 'write' }, action))
    .toEqual({ content: 'written', isError: false })
  expect(action).toHaveBeenCalledTimes(1)
})

it('normalizes thrown errors, checks cancellation and rejects duplicate registrations', async () => {
  const registry = new ToolRegistry(definitions), args = { path: 'a', limit: 1, mode: 'read' }
  const action = vi.fn(() => 'side effect')
  expect(await registry.execute('write', args, action, () => true)).toMatchObject({ errorCode: 'canceled' })
  expect(action).not.toHaveBeenCalled()
  expect(await registry.execute('write', args, () => { throw new Error('disk failed') }))
    .toMatchObject({ content: 'Error: disk failed', errorCode: 'execution_error' })
  expect(() => new ToolRegistry([...definitions, ...definitions])).toThrow('Duplicate')
})

it('requires own properties instead of accepting arguments inherited from a prototype', () => {
  const registry = new ToolRegistry(definitions)
  const inherited = Object.create({ path: 'inherited', limit: 5, mode: 'write' })
  expect(registry.validate('write', inherited)).toMatchObject({ errorCode: 'invalid_arguments' })
})
it('returns the allowed enum values so a model can repair its call',()=>{
 const registry=new ToolRegistry(definitions)
 expect(registry.validate('write',{path:'a',limit:1,mode:'destroy'})?.content).toContain('allowed values: ["read","write"]')
})
it('explains completion without accepting an invalid task status',async()=>{
 const registry=new ToolRegistry([{type:'function',function:{name:'update_task',parameters:{type:'object',properties:{status:{type:'string',enum:['running','blocked','awaiting_input']}}}}}])
 const action=vi.fn(()=> 'must not run')
 const result=await registry.execute('update_task',{status:'done'},action)
 expect(result.content).toContain('["running","blocked","awaiting_input"]')
 expect(result.content).toContain('omit task status')
 expect(result.errorCode).toBe('invalid_arguments')
 expect(action).not.toHaveBeenCalled()
})
