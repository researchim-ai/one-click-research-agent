// The UI sends only a workspace path and the user's focus. Never promote
// text from a generated document to a user instruction.
export function reportPath(path: string): string | undefined {
  const relative = path.replace(/\\/g, '/').replace(/^\.\//,'')
  return /^\.research\/[^/\r\n"<>:]+\/report\.md$/.test(relative) &&
    !['.','..'].includes(relative.split('/')[1]) ? relative : undefined
}

export function experimentSource(message: string) {
  const first = message.split('\n',1)[0].trim()
  const match = /^(?:Проверить гипотезу по отчёту|Test a hypothesis from) "([^"]+)"$/.exec(first)
  return match && reportPath(match[1]) || undefined
}

export function experimentRequest(path: string, focus: string, ru: boolean, limits?: TrialLimits) {
  const report = reportPath(path)
  if (!report) throw new Error('Invalid report path')
  if (limits && !validLimits(limits)) throw new Error('Invalid experiment budget')
  return [
    ru ? `Проверить гипотезу по отчёту "${report}"` : `Test a hypothesis from "${report}"`,
    ...(limits ? [ru
      ? `Лимиты эксперимента · ${limits.attempts} попыток · ${limits.minutes} мин · ${limits.launches} запусков`
      : `Trial limits · ${limits.attempts} attempts · ${limits.minutes} min · ${limits.launches} launches`] : []),
    focus.trim() || (ru ? 'Выбери главный открытый вопрос, который можно проверить локально.' : 'Choose the most important unresolved question that can be tested locally.'),
    ru ? 'Прочитай отчёт и проверь первоисточники. Найди пробел в данных или расхождение. Назови сравниваемые работы и условия. Перед запуском зафиксируй гипотезу, базовый вариант, метрику и критерий успеха. Проведи воспроизводимое сравнение кодом на одинаковых входных данных. Сохрани код и результаты отдельно от исследования. Покажи измерения, ограничения и решение. Если данных или ресурсов нет, объясни, что мешает. Не подменяй эксперимент имитацией.'
      : 'Read the report and inspect the underlying sources. Identify a gap or disagreement and name the studies and conditions. Before running, register a hypothesis, baseline, metric and success criterion. Run a reproducible comparison in code on matched inputs. Save code and results separately from the research. Report measurements, limitations and a decision. If data or resources are unavailable, explain the blocker. Never substitute a simulation for the requested test.',
    ...(limits ? [ru
      ? 'Команды уже запускаются в корне проекта. Используй относительные пути без cd. После отрицательного или неопределённого результата объясни причину, измени гипотезу или метод и повтори в пределах лимитов. Сохрани исходный критерий успеха. Остановись при успехе, исчерпании бюджета или отсутствии обоснованного следующего шага. Сравни попытки и укажи причину остановки.'
      : 'Commands run in the project root. Use relative paths without cd. After a negative or inconclusive result, explain why, revise the hypothesis or method and retry within budget. Keep the original success criterion. Stop on success, exhausted budget or no justified next step. Compare attempts and explain why you stopped.'] : []),
  ].join('\n')
}

export interface TrialLimits { attempts: number; minutes: number; launches: number }
export const defaultTrialLimits: TrialLimits = { attempts: 3, minutes: 15, launches: 6 }
export const maxTrialLimits: TrialLimits = { attempts: 12, minutes: 240, launches: 48 }
export function validLimits(limits: TrialLimits) {
  return (Object.keys(maxTrialLimits) as (keyof TrialLimits)[]).every(k=>
    Number.isInteger(limits[k]) && limits[k]>=1 && limits[k]<=maxTrialLimits[k])
}

export function trialLimits(message:string): TrialLimits | undefined {
  if (!experimentSource(message)) return
  const line=message.split(/\r?\n/,2)[1] ?? ''
  const match=/^(?:Лимиты эксперимента|Trial limits) · (\d+) (?:попыток|attempts) · (\d+) (?:мин|min) · (\d+) (?:запусков|launches)$/.exec(line)
  if (!match) return
  const limits={attempts:Number(match[1]),minutes:Number(match[2]),launches:Number(match[3])}
  if (!validLimits(limits)) throw new Error('Invalid experiment budget')
  return limits
}
