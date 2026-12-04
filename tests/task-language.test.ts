import { it, expect } from 'vitest'
import { needsRussianPresentation, validateTaskLanguage } from '../electron/task-language'
import { TASK_TOOLS, taskToolDefinitions } from '../electron/task-tools'
import { taskCheckLabel, taskReasonLabel } from '../src/utils/task-presentation'
import { beginTask, verifyTask, recheckTask } from '../electron/task-state'

it('rejects English generated plan text in Russian mode without changing technical literals', () => {
  expect(validateTaskLanguage({ steps: [{ id: 'read', title: 'Read input.json', status: 'doing' }] }, 'ru')).toContain('по-русски')
  expect(validateTaskLanguage({ title: 'Проверить данные', steps: [{ id: 'read', title: 'Прочитать input.json', status: 'doing' }], criteria: [{ id: 'json', title: 'Результат содержит корректный JSON' }] }, 'ru')).toBeNull()
  expect(validateTaskLanguage({ reason: 'Which format should I use?', status: 'awaiting_input' }, 'ru')).toContain('по-русски')
  expect(validateTaskLanguage({ title: 'Read source files' }, 'en')).toBeNull()
  expect(needsRussianPresentation('JSON · SHA-256 · input.json · `read_file`')).toBe(false)
})
it('keeps the language rule in the first sentence used by compact tool schemas', () => {
  expect(taskToolDefinitions('ru')[0].function.description!.split('.')[0]).toContain('по-русски')
  expect(TASK_TOOLS[0].function.parameters.properties.title.maxLength).toBe(200)
})
it.each([
  ['file_exists','Файл найден'],['json_valid','Корректный JSON'],['text_contains','Нужный текст найден'],
  ['sha256','Контрольная сумма'],['tool_succeeded','Успех инструмента'],['response_contains','Финальный ответ'],
] as const)('renders %s diagnostics in Russian with exact file paths preserved', (kind, expected) => {
  const result = { check: { criterion_id: 'a', kind, path: kind === 'tool_succeeded' || kind === 'response_contains' ? undefined : 'result.json' }, passed: true, detail: 'English technical diagnostic', at: 0 }
  expect(taskCheckLabel(result, 'ru')).toContain(expected)
  expect(taskCheckLabel(result, 'ru')).not.toContain('English')
  expect(taskCheckLabel(result, 'en')).toBe('English technical diagnostic')
  if(result.check.path) expect(taskCheckLabel(result, 'ru')).toContain('result.json')
})
it('localizes pending and failed checks as well as runtime reasons', () => {
  const check = { criterion_id: 'a', kind: 'json_valid' as const, path: 'input.json' }
  expect(taskCheckLabel({ check, passed: false, deferred: true, detail: 'Registered', at: 0 }, 'ru')).toContain('Будет проверено')
  expect(taskCheckLabel({ check, passed: false, detail: 'Artifact changed after verification', at: 0 }, 'ru')).toContain('изменился')
  expect(taskCheckLabel({ check, passed: false, detail: 'ENOENT', at: 0 }, 'ru')).toContain('не найден')
  expect(taskReasonLabel({ ...beginTask(undefined,'Вопрос','general'), reason: 'Criterion missing', reasonCode: 'criteria_incomplete' }, 'ru')).toContain('неподтверждённые критерии')
})
it('detects English presentation prose while preserving exact literals, code and quoted sources', async () => {
  const { taskAnswerLanguageIssue } = await import('../electron/task-language')
  expect(taskAnswerLanguageIssue('Проверка: passed', 'ru')).toBe(true)
  expect(taskAnswerLanguageIssue('Результат\nAll checks passed.', 'ru')).toBe(true)
  expect(taskAnswerLanguageIssue('Источники:\n[Attention Is All You Need](https://example.invalid/paper)', 'ru')).toBe(false)
  expect(taskAnswerLanguageIssue('Проверка пройдена. Файл `result.json`, значение `EXACT_RU_NONCE_37`.', 'ru')).toBe(false)
  expect(taskAnswerLanguageIssue('Значение: PASSED', 'ru', ['PASSED'])).toBe(false)
  expect(taskAnswerLanguageIssue('Цитата: «All checks passed».\n```json\n{"status":"passed"}\n```', 'ru')).toBe(false)
})
it('preserves observed JSON field labels without exempting unrelated English prose', async () => {
  const { taskAnswerLanguageIssue, observedJsonFieldNames } = await import('../electron/task-language')
  const observations: any[] = [{ ok: true, tool: 'read_file', excerpt: '[result.json]\n1|{"token":"EXACT_71","count":317,"citation":7}' }, { ok: false, tool: 'read_file', excerpt: '{"failed":"x"}' }]
  const fields = observedJsonFieldNames(observations)
  expect(fields).toEqual(['token','count','citation'])
  expect(taskAnswerLanguageIssue('Готово.\n- **token**: `EXACT_71`\n- **count**: `317`\n- **citation**: `7`', 'ru', [], fields)).toBe(false)
  expect(taskAnswerLanguageIssue('Готово.\n- **count**: passed', 'ru', [], fields)).toBe(true)
  expect(taskAnswerLanguageIssue('Готово.\nCount the files and return all results.', 'ru', [], fields)).toBe(true)
  expect(taskAnswerLanguageIssue('Готово.\n- **unknown_label**: `17`', 'ru', [], fields)).toBe(false) // snake_case identifiers are preserved independently
})
