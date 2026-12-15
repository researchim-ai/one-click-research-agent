import type { TaskExperiment } from '../../electron/task-experiments'

export function TaskExperiments({ experiments, language }: { experiments: TaskExperiment[]; language: 'ru' | 'en' }) {
  if (!experiments.length) return null
  const ru = language === 'ru'
  const states = ru ? { planned: 'Запланирован', running: 'Проверяется', concluded: 'Завершён', abandoned: 'Остановлен без вывода' }
    : { planned: 'Planned', running: 'Running', concluded: 'Concluded', abandoned: 'Abandoned without an outcome' }
  const outcomes = ru ? { supported: 'Гипотеза поддержана', refuted: 'Гипотеза опровергнута', inconclusive: 'Данных недостаточно' }
    : { supported: 'Hypothesis supported', refuted: 'Hypothesis refuted', inconclusive: 'Inconclusive' }
  const decisions = ru ? { implement: 'Перейти к реализации', revise: 'Пересмотреть подход', discard: 'Отказаться от варианта', investigate: 'Исследовать дальше' }
    : { implement: 'Implement', revise: 'Revise the approach', discard: 'Discard the option', investigate: 'Investigate further' }
  return <section aria-label={ru ? 'Гипотезы и эксперименты' : 'Hypotheses and experiments'} className="space-y-3">
    <div><h2 className="text-sm font-medium">{ru ? 'Гипотезы и эксперименты' : 'Hypotheses and experiments'}</h2><p className="mt-1 text-xs text-zinc-400">{ru ? 'Идея → проверка → наблюдения → решение → реализация. Выводы агента по экспериментам не заменяют проверку готового результата.' : 'Idea → trial → observations → decision → implementation. Experiment interpretations do not replace acceptance checks.'}</p></div>
    {experiments.map((experiment, i) => <article key={experiment.id} className={`space-y-3 rounded-lg border p-4 ${experiment.status === 'running' ? 'border-blue-700 bg-blue-950/20' : 'border-zinc-800 bg-zinc-950/30'}`}>
      <div className="flex flex-wrap justify-between gap-2 text-xs"><span className="text-zinc-500">{ru ? 'Попытка' : 'Attempt'} {i + 1}{experiment.parentId ? ` · ${ru ? 'после попытки' : 'after attempt'} ${experiments.findIndex(e => e.id === experiment.parentId) + 1}` : ''}</span><span className={experiment.status === 'running' ? 'text-blue-300' : 'text-zinc-400'}>{states[experiment.status]}</span></div>
      <h3 className="break-words text-sm font-medium">{experiment.hypothesis}</h3>
      {experiment.report && <details className="text-xs text-zinc-400"><summary className="cursor-pointer">{ru ? 'Исходный отчёт' : 'Source report'}</summary><p className="mt-1 break-all">{experiment.report.path}</p><p className="break-all">{ru ? 'Отпечаток наблюдения' : 'Observation digest'} · SHA-256 {experiment.report.digest}</p></details>}
      <dl className="space-y-2 text-sm"><div><dt className="text-xs text-zinc-500">{ru ? 'Как проверяем' : 'Method'}</dt><dd className="whitespace-pre-wrap break-words text-zinc-300">{experiment.method}</dd></div><div><dt className="text-xs text-zinc-500">{ru ? 'Ожидаемый признак успеха' : 'Success criterion'}</dt><dd className="whitespace-pre-wrap break-words text-zinc-300">{experiment.successCriterion}</dd></div></dl>
      {experiment.measurement && <p className="text-sm text-zinc-300">
        {experiment.measurement.passed ? (ru ? 'Условие выполнено' : 'Criterion met') : (ru ? 'Условие не выполнено' : 'Criterion not met')}
        {' · '}<code>{experiment.measurement.leftValue} {experiment.measurement.operator} {experiment.measurement.rightValue}</code>
      </p>}
      {experiment.outcome && <p className="text-sm text-zinc-200">{outcomes[experiment.outcome]} <span className="text-xs text-zinc-500">{ru ? '· оценка агента' : '· agent interpretation'}</span></p>}
      {experiment.conclusion && <p className="whitespace-pre-wrap break-words text-sm text-zinc-400">{experiment.conclusion}</p>}
      {experiment.decision && <p className="text-sm text-blue-300">{ru ? 'Решение: ' : 'Decision: '}{decisions[experiment.decision]}{experiment.decision === 'implement' ? (ru ? ' · внедрение проверяется отдельно' : ' · implementation checked separately') : ''}</p>}
      {experiment.evidence.length > 0 && <details className="text-xs text-zinc-400"><summary className="cursor-pointer">{ru ? 'Наблюдаемые результаты' : 'Observed results'} · {new Set(experiment.evidence.map(item => item.observation.id)).size}</summary><div className="mt-2 space-y-3">{experiment.evidence.map(item => <figure key={JSON.stringify([item.observation.id,item.quote])} className="rounded border border-zinc-800 p-3"><figcaption className="mb-2">{item.observation.tool} · {item.observation.ok ? (ru ? 'инструмент выполнен' : 'tool succeeded') : (ru ? 'ошибка инструмента' : 'tool failed')} · {new Date(item.observation.at).toLocaleString(ru ? 'ru-RU' : 'en-US')}</figcaption><blockquote className="whitespace-pre-wrap break-words font-mono text-zinc-300">{item.quote}</blockquote><details className="mt-2 text-zinc-500"><summary className="cursor-pointer">{ru ? 'Происхождение' : 'Provenance'}</summary><p className="break-all">{item.observation.id}<br/>SHA-256: {item.observation.digest}</p>{item.observation.command && <pre className="whitespace-pre-wrap break-words">{JSON.stringify(item.observation.command, null, 2)}</pre>}</details></figure>)}</div></details>}
    </article>)}
  </section>
}
