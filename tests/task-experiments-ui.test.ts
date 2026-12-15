// @vitest-environment jsdom
import { act, createElement } from 'react'
import { createRoot } from 'react-dom/client'
import { expect, it } from 'vitest'
import { TaskExperiments } from '../src/components/TaskExperiments'
import { addTaskObservation, beginTask, updateTask } from '../electron/task-state'
import { recordExperiment } from '../electron/task-experiments'

it('shows actual quotes and failures in Russian, separates an agent judgment from implementation and preserves finished trials', async () => {
  ;(globalThis as any).IS_REACT_ACT_ENVIRONMENT = true
  let task = updateTask(beginTask(undefined, 'Улучшить поиск', 'general'), { criteria: [{ id: 'search', title: 'Поиск работает' }] })
  const plan = { action: 'plan' as const, id: 'first', criterion_id: 'search', hypothesis: 'Нормализация улучшит поиск', method: 'Сравнить выдачу на одинаковых запросах', success_criterion: 'Все контрольные документы найдены' }
  task = recordExperiment(recordExperiment(task, plan), { action: 'start', id: 'first' })
  task = addTaskObservation(task, 'execute_command', 'Exit code: 1\nFixture unavailable', false)
  task = recordExperiment(task, { action: 'conclude', id: 'first', outcome: 'inconclusive', decision: 'revise', conclusion: 'Набор данных недоступен', evidence: [{ observation_id: task.observations[0].id, quote: 'Fixture unavailable' }] })
  task = recordExperiment(task, { ...plan, id: 'second', parent_id: 'first' })
  task = recordExperiment(task, { action: 'start', id: 'second' })
  task = addTaskObservation(task, 'execute_command', 'Exit code: 0\nRetrieved 4/4', true)
  task = recordExperiment(task, { action: 'conclude', id: 'second', outcome: 'supported', decision: 'implement', conclusion: 'Контрольные документы найдены; нужно проверить интеграцию', evidence: [{ observation_id: task.observations.at(-1)!.id, quote: 'Retrieved 4/4' }] })
  const host = document.createElement('div'); document.body.appendChild(host)
  const root = createRoot(host)
  try {
    await act(async () => root.render(createElement(TaskExperiments, { experiments: task.experiments!, language: 'ru' })))
    expect(host.querySelectorAll('article')).toHaveLength(2)
    expect(host.textContent).toContain('ошибка инструмента')
    expect(host.textContent).toContain('Данных недостаточно')
    expect(host.textContent).toContain('оценка агента')
    expect(host.textContent).toContain('внедрение проверяется отдельно')
    expect(host.textContent).toContain('Fixture unavailable')
    expect(host.textContent).toContain('Retrieved 4/4')
    expect(host.textContent).not.toContain('Hypothesis supported')
    expect(host.querySelector('blockquote')?.textContent).toBe('Fixture unavailable')
    expect(host.querySelector('details summary')?.textContent).toBe('Наблюдаемые результаты · 1')
    const measured = { ...task.experiments![1], successCriterion: 'candidate > baseline',
      measurement: { observationId: task.observations.at(-1)!.id, leftValue: 4, operator: '>', rightValue: 2, passed: true } }
    await act(async () => root.render(createElement(TaskExperiments, { experiments: [measured], language: 'ru' })))
    expect(host.textContent).toContain('Условие выполнено · 4 > 2')
    await act(async () => root.render(createElement(TaskExperiments, { experiments: [measured], language: 'en' })))
    expect(host.textContent).toContain('Criterion met · 4 > 2')
    await act(async () => root.render(createElement(TaskExperiments, { experiments: [], language: 'ru' })))
    expect(host.textContent).toBe('')
  } finally { await act(async () => root.unmount()); host.remove() }
})

it('launches a report trial only after explicit submission and normalizes Windows paths',async()=>{
  const {ReportExperiment}=await import('../src/components/ReportExperiment')
  const {experimentSource,reportPath}=await import('../report-experiment')
  ;(globalThis as any).IS_REACT_ACT_ENVIRONMENT=true
  const host=document.createElement('div'),root=createRoot(host)
  const messages:string[]=[]
  const props={path:'.research\\мой проект\\report.md',ru:true,unsaved:true,start:async(text:string)=>{messages.push(text);return true}}
  try {
    await act(async()=>root.render(createElement(ReportExperiment,props)))
    expect(host.querySelector('button')!.disabled).toBe(true)
    await act(async()=>root.render(createElement(ReportExperiment,{...props,unsaved:false})))
    expect(messages).toEqual([])
    await act(async()=>host.querySelector('button')!.click())
    expect(messages).toHaveLength(1)
    expect(experimentSource(messages[0])).toBe('.research/мой проект/report.md')
    expect(reportPath('.research/../report.md')).toBeUndefined()
    expect(reportPath('docs/report.md')).toBeUndefined()
  } finally {await act(async()=>root.unmount())}
})
