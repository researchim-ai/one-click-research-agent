import { AsyncLocalStorage } from 'node:async_hooks'

// Each worker can serve more than one project. Progress belongs to the turn,
// never to a global listener or the model's message history.
type Sink = (label:string, detail?:string)=>void
const progress = new AsyncLocalStorage<{ru:boolean; emit:Sink}>()

export function withReportProgress<T>(ru:boolean, emit:Sink, run:()=>T) {
  return progress.run({ru,emit}, run)
}

export function reportStage(stage:'annotations'|'retry'|'sections'|'synthesis'|'review'|'verify',
    range?:string, total?:number) {
  const listener=progress.getStore()
  if (!listener) return
  const {ru,emit}=listener
  const labels = {
    annotations: ['Готовлю описания работ','Preparing source descriptions'],
    retry: ['Уточняю описания работ','Refining source descriptions'],
    sections: ['Сверяю выводы с вопросами плана','Checking findings against the plan'],
    synthesis: ['Сопоставляю результаты исследований','Comparing study results'],
    review: ['Вычитываю отчёт','Reviewing the report'],
    verify: ['Проверяю сохранённый отчёт','Verifying the saved report'],
  }
  emit(labels[stage][ru ? 0 : 1],range && total ? range+(ru?' из ':' of ')+total : undefined)
}
