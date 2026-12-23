import { expect, it } from 'vitest'
import { earlierInputs, rememberInput } from '../electron/dialog-memory'

it('recalls only missing user inputs and preserves the order of corrections after reload', () => {
  const inputs = ['Проект Vega. Порог 73.', 'x'.repeat(10000), 'Теперь порог 41.', 'Кто редактор?']
    .reduce<string[]>((prior, message) => rememberInput(prior, message), [])
  const history = [{role:'tool',content:'Теперь порог 41.'}, {role:'user',content:'Кто редактор?'}]
  const recall = earlierInputs(JSON.parse(JSON.stringify(inputs)), history, 600)
  expect(recall).toContain(JSON.stringify([inputs[0], inputs[1]]))
  expect(recall).not.toContain('Кто редактор?')
  expect(recall).not.toContain('xxxx')
  expect(earlierInputs(inputs, inputs.map(content=>({role:'user',content})),600)).toBe('')
})

it('bounds retained inputs and keeps the initial brief and recent corrections', () => {
  let inputs = rememberInput(undefined,'Original brief')
  for(let i=0;i<200;i++) inputs=rememberInput(inputs,'Current value '+i)
  expect(inputs).toHaveLength(24)
  const text = earlierInputs(inputs,[],150)
  expect(text).toContain('Original brief')
  expect(text).toContain('Current value 199')
  expect(text).not.toContain('Current value 180')
  expect(earlierInputs(inputs,[],50)).toBe('')
})
