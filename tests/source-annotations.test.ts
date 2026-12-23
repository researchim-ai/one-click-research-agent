import { expect, it, vi } from 'vitest'
import { generateSourceSummaries } from '../electron/source-annotations'
import { withReportProgress } from '../electron/report-progress'

const materials = ['paper1','paper2','paper3'].map(id => ({
  id, title:'Title '+id, abstract:'Abstract '+id, excerpt:'Excerpt '+id, evidence:[],
}))

it('retries only missing and mixed-language descriptions, matching ids even after reordering', () => {
  const paper1 = 'Авторы описывают эксперимент с генерацией весов.'
  const paper2 = 'В работе изучают проблему катастрофического забывания.'
  const paper3 = 'Авторы сравнили две архитектуры гиперсетей.'
  const chat = vi.fn()
    .mockReturnValueOnce(JSON.stringify({paper2:'Работа решает проблему灾难性遗忘 в нейронных сетях.',paper1,unknown:paper3}))
    .mockReturnValueOnce(JSON.stringify({paper3,paper2,paper1:'Нельзя заменять уже принятое описание.'}))
  const activity=vi.fn()
  const result=withReportProgress(false,activity,()=>generateSourceSummaries(materials,true,90000,chat))
  expect(Object.fromEntries(result)).toEqual({paper1,paper2,paper3})
  expect(activity.mock.calls).toEqual([['Preparing source descriptions','1–3 of 3'],['Refining source descriptions','1–2 of 2']])
  expect(chat).toHaveBeenCalledTimes(2)
  expect(chat.mock.calls[1][1]).not.toContain('paper1')
})

it('bounds retries for malformed JSON and stops when the server is offline', () => {
  const chat = vi.fn().mockReturnValue('broken JSON')
  expect(generateSourceSummaries(materials,false,90000,chat).size).toBe(0)
  expect(chat).toHaveBeenCalledTimes(3)
  chat.mockClear().mockReturnValue('')
  expect(generateSourceSummaries(materials,false,90000,chat).size).toBe(0)
  expect(chat).toHaveBeenCalledTimes(1)
})

it('keeps quantitative comparisons with their evidence and preserves model names', () => {
  const qualitative = 'Zhyper generates compact adapters from a description for LLaMA 3.'
  const chat = vi.fn()
    .mockReturnValueOnce(JSON.stringify({paper1:'Zhyper reduces parameter counts by 26x.'}))
    .mockReturnValueOnce(JSON.stringify({paper1:qualitative}))
  expect(generateSourceSummaries(materials.slice(0,1),false,90000,chat).get('paper1')).toBe(qualitative)
})
