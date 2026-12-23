import type { AgentTask, TaskCheckResult } from '../../electron/task-state'

export function taskCheckLabel(result: TaskCheckResult, language: 'ru' | 'en'): string {
  if (language === 'en') return result.detail
  const path = result.check.path ? `: ${result.check.path}` : ''
  if (result.check.command) {
    if (result.passed) return 'Проверочная команда выполнена успешно; входные файлы не изменились'
    if (/input limit|32 MiB/.test(result.detail)) return 'Слишком большой набор входных файлов — сузьте inputs в настройках гейта'
    if (/Project command failed/.test(result.detail)) return 'Проверочная команда завершилась ошибкой или не выдала ожидаемый текст'
    if (/inputs changed/.test(result.detail)) return 'Входные файлы изменились — выполните проверочную команду заново'
    return 'Проверочная команда ещё не подтверждена: ' + result.check.command
  }
  if (result.deferred) return 'Будет проверено при подготовке финального ответа'
  if (result.passed) {
    switch (result.check.kind) {
      case 'file_exists': return 'Файл найден' + path
      case 'json_valid': return 'Корректный JSON' + path
      case 'text_contains': return 'Нужный текст найден в файле' + path
      case 'sha256': return 'Контрольная сумма SHA-256 совпадает' + path
      case 'tool_succeeded': return result.refreshedFrom ? 'Подтверждено последним запуском той же команды' : 'Успех инструмента и ожидаемый результат подтверждены'
      case 'response_contains': return 'Финальный ответ содержит обязательный текст'
      case 'experiment_concluded': return 'Эксперимент завершён с указанным исходом: ' + result.check.experiment_id
    }
  }
  const detail = result.detail
  if (/Artifact changed/.test(detail)) return 'Файл изменился после проверки — нужна повторная проверка' + path
  if (/outside the workspace/.test(detail)) return 'Файл находится за пределами рабочей папки'
  if (/ENOENT|no such file/.test(detail)) return 'Файл не найден' + path
  if (/not a regular file/.test(detail)) return 'Для проверки нужен обычный файл' + path
  if (/2 MiB/.test(detail)) return 'Файл больше 2 МиБ — проверьте его отдельной командой'
  if (/Unknown or expired observation/.test(detail)) return 'Результат инструмента не найден или устарел — выполните проверку заново'
  if (/newer result|later action/.test(detail)) return 'После проверки появились новые действия или результаты — нужна повторная проверка'
  if (/Final response/.test(detail)) return 'В финальном ответе отсутствует обязательный текст'
  switch (result.check.kind) {
    case 'file_exists': return 'Не удалось подтвердить наличие файла' + path
    case 'json_valid': return 'Не удалось подтвердить корректность JSON' + path
    case 'text_contains': return 'Нужный текст не найден' + path
    case 'sha256': return 'Контрольная сумма не подтверждена' + path
    case 'tool_succeeded': return 'Успех инструмента или ожидаемый результат не подтверждён'
    case 'response_contains': return 'В финальном ответе отсутствует обязательный текст'
    case 'experiment_concluded': return 'Эксперимент ещё не завершён с указанным исходом: ' + result.check.experiment_id
  }
}
export function taskReasonLabel(task: AgentTask, language: 'ru' | 'en'): string {
  if (language === 'en' || (task.partialReportSaved && task.completion==='partial')) return task.reason
  switch (task.reasonCode) {
    case 'criteria_incomplete': return 'Остались незавершённые шаги, эксперименты или неподтверждённые критерии. Подробности — в плане и проверках ниже.'
    case 'search_loop': return 'Исследование приостановлено: повторные поиски не дают новых результатов. Материалы сохранены; нужен другой запрос или источник.'
    case 'research_stalled': return 'Исследование приостановлено: проверки остаются невыполненными без нового прогресса. Материалы сохранены; нужен другой способ устранить блокер.'
    case 'research_incomplete': return 'Исследование не завершено: отчёт или актуальные проверки качества ещё не готовы.'
    case 'plan_review': return 'Проверьте и утвердите план исследования.'
    case 'runtime_error': return 'Выполнение остановлено из-за ошибки. Подробности доступны в ходе выполнения.'
    default: return task.status === 'completed' ? '' : task.reason
  }
}
