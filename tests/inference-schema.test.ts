import { it, expect } from 'vitest'
import { inferenceSchema, inferenceToolDefinitions } from '../electron/inference-schema'
import { classifyLlmError, LlmHttpError } from '../electron/inference-errors'
import { TASK_TOOLS } from '../electron/task-tools'
import { ToolRegistry } from '../electron/tool-registry'

it('projects nested task constraints without weakening runtime validation or mutating definitions', () => {
  const original=structuredClone(TASK_TOOLS)
  const projected=inferenceToolDefinitions(TASK_TOOLS)
  const expected=projected.find(t=>t.function.name==='verify_task')!.function.parameters.properties.checks.items.properties.expected
  expect(expected.maxLength).toBeUndefined();expect(expected.description).toContain('maxLength=2000')
  expect(projected[0].function.parameters.properties.steps.maxItems).toBeUndefined()
  expect(projected[0].function.parameters.properties.steps.items.required).toEqual(['id','title','status'])
  expect(TASK_TOOLS).toEqual(original)
  const registry=new ToolRegistry(TASK_TOOLS)
  expect(registry.validate('verify_task',{checks:[{criterion_id:'x',kind:'response_contains',target:'final_response',expected:'x'.repeat(2001)}]})?.errorCode).toBe('invalid_arguments')
  expect(registry.validate('update_task',{steps:Array.from({length:13},(_,i)=>({id:String(i),title:'x',status:'pending'}))})?.errorCode).toBe('invalid_arguments')
})

it('preserves property names and literal objects that happen to contain schema keywords', () => {
  const literal={maxLength:2000,minItems:1}
  const source={type:'object',properties:{maxLength:{type:'string',maxLength:2000},choice:{enum:[literal]}},const:literal,
    $defs:{entry:{type:'array',maxItems:12,items:{type:'string',maxLength:1000}}},anyOf:[{type:'string',minLength:1}]}
  const projected=inferenceSchema(source)
  expect(projected.properties.maxLength.type).toBe('string')
  expect(projected.properties.choice.enum).toEqual([literal]);expect(projected.const).toEqual(literal)
  expect(projected.$defs.entry.maxItems).toBeUndefined();expect(projected.$defs.entry.items.maxLength).toBeUndefined()
  expect(projected.anyOf[0].minLength).toBeUndefined()
})

it('classifies grammar errors ahead of context words and does not infer context overflow from HTTP status', () => {
  expect(classifyLlmError(new LlmHttpError(400,JSON.stringify({error:{message:'Failed to initialize samplers: failed to parse grammar'}})))).toBe('grammar')
  expect(classifyLlmError(Error('context setup: failed to parse grammar'))).toBe('grammar')
  expect(classifyLlmError(Error('HTTP 400: invalid tool schema'))).toBe('other')
  expect(classifyLlmError(Error('HTTP 500: CUDA backend failure'))).toBe('other')
  expect(classifyLlmError(Error('HTTP 400: invalid context configuration'))).toBe('other')
  expect(classifyLlmError(Error('HTTP 400: request exceeds the available context size; n_ctx=8192'))).toBe('context')
  expect(classifyLlmError(Error('maximum context length is 8192 tokens, but the request exceeds this limit'))).toBe('context')
})
