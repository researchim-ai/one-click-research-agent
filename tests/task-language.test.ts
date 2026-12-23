import { it, expect } from 'vitest'
import { needsRussianPresentation, validateTaskLanguage, localizeTaskStatusWords, alignRequiredAnswerCase } from '../electron/task-language'
import { TASK_TOOLS, taskToolDefinitions } from '../electron/task-tools'
import { taskCheckLabel, taskReasonLabel } from '../src/utils/task-presentation'
import { beginTask, verifyTask, recheckTask } from '../electron/task-state'

it('aligns the case of required prose without inventing missing text or rewriting code and citations', () => {
  expect(alignRequiredAnswerCase('### Что изменилось\nТесты 8/8\n### Ограничения',['что изменилось','8/8','ограничения'])).toBe('### что изменилось\nТесты 8/8\n### ограничения')
  const protectedText='`Foo` "Foo"\n> Foo\n```js\nconst Foo=1\n```\nhttps://example.test/Foo'
  expect(alignRequiredAnswerCase(protectedText,['foo'])).toBe(protectedText)
  expect(alignRequiredAnswerCase('[Foo](/tmp/Foo)',['foo'])).toBe('[Foo](/tmp/Foo)')
  expect(alignRequiredAnswerCase('No result yet',['TOKEN_42'])).toBe('No result yet')
  expect(localizeTaskStatusWords(alignRequiredAnswerCase('passed',['PASSED']),'ru',['PASSED'])).toBe('PASSED')
})

it('localizes known status prose while preserving exact evidence, links, code and required answer literals', () => {
  const text='Проверка — passed. Задание completed. `passed` "failed" https://example.test/passed\n```js\nconst pending = true\n```\nТочный ответ: TASK_SUCCESS\nfailed'
  const result=localizeTaskStatusWords(text,'ru',['TASK_SUCCESS'])
  expect(result).toContain('Проверка — пройдено. Задание завершено.')
  expect(result).toContain('`passed` "failed" https://example.test/passed')
  expect(result).toContain('const pending = true')
  expect(result).toContain('TASK_SUCCESS\nне пройдено')
  expect(localizeTaskStatusWords('passed','ru',['passed'])).toBe('passed')
  expect(localizeTaskStatusWords('> Original result: passed\nСтатус: passed','ru')).toBe('> Original result: passed\nСтатус: пройдено')
  expect(localizeTaskStatusWords(text,'en')).toBe(text)
  expect(localizeTaskStatusWords('[passed](/tmp/passed)\nСтатус: passed','ru')).toBe('[passed](/tmp/passed)\nСтатус: пройдено')
  expect(localizeTaskStatusWords('Research completed. All quality gates passed.','ru')).toBe('Research completed. All quality gates passed.')
  expect(localizeTaskStatusWords('- `node verify.cjs` → `PUBLIC_CHECKS_OK`, exit code 0.','ru',['PUBLIC_CHECKS_OK'])).toBe('- `node verify.cjs` → `PUBLIC_CHECKS_OK`, код завершения 0.')
})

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
  expect(taskAnswerLanguageIssue('LEMON-4372', 'ru')).toBe(false)
  expect(taskAnswerLanguageIssue('Found LEMON-4372', 'ru')).toBe(true)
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
it('accepts Russian project summaries with Latin technical headings, model names and table labels',async()=>{
 const {taskAnswerLanguageIssue}=await import('../electron/task-language')
 const text='Судя по всему, в проекте было несколько направлений.\n\n## Что уже сделано\n\n### 1. BDH-CQ — воспроизведение\n- Результат: проверка завершена, unseen tasks ещё нужно изучить.\n\n### 2. Small reasoning models (1B-4B) — landscape\n- Статус: исследование завершено.\n\n| Method | Score |\n|---|---|\n| Qwen3-1.7B + GRPO | 0.42 |\n\nКакой вариант тебя интересует?'
 expect(taskAnswerLanguageIssue(text,'ru')).toBe(false)
 expect(taskAnswerLanguageIssue(text+'\nThe requested verification has finished.','ru')).toBe(true)
 expect(taskAnswerLanguageIssue('## Results\nThe requested verification has finished.','ru')).toBe(true)
})
it('rejects localization that loses measurements, code, identifiers or links',async()=>{
 const {preservesAnswerPayload}=await import('../electron/task-language')
 const original='Model Qwen3-1.7B reached 42% on 100 cases. Run `python train.py`. See [Source](https://example.invalid/paper).'
 const translated='Модель Qwen3-1.7B достигла 42% на 100 примерах. Запуск: `python train.py`. Источник: [Source](https://example.invalid/paper).'
 expect(preservesAnswerPayload(original,translated)).toBe(true)
 expect(preservesAnswerPayload(original,translated.replace('42%','43%'))).toBe(false)
 expect(preservesAnswerPayload(original,translated.replace('Qwen3-1.7B','Qwen3-1.8B'))).toBe(false)
 expect(preservesAnswerPayload(original,translated.replace('`python train.py`','`python other.py`'))).toBe(false)
})

it('accepts technical thresholds and names the actual invalid experiment fields',async()=>{
  const {experimentLanguageIssue}=await import('../electron/task-language')
  for (const success_criterion of ['candidate > baseline','candidate > baseline (candidate ≥ 2)','recall >= 0.9','score.f1 ≥ 95%']) {
    expect(experimentLanguageIssue({hypothesis:'Больше совпадений',success_criterion},'ru')).toBeNull()
  }
  expect(experimentLanguageIssue({success_criterion:'More matches than baseline'},'ru')).toContain('success_criterion')
})

it('does not append a translation warning or rewrite JSON booleans and status fields',async()=>{
  const { taskAnswerLanguageIssue } = await import('../electron/task-language')
  for(const payload of ['{"conflict":true,"passed":false,"id":null}', '[{"status":"failed","active":true}]']){
    expect(taskAnswerLanguageIssue(payload,'ru')).toBe(false)
    expect(localizeTaskStatusWords(payload,'ru')).toBe(payload)
    expect(alignRequiredAnswerCase(payload,['TRUE'])).toBe(payload)
  }
  expect(taskAnswerLanguageIssue('{"value":true}\nThis is the result','ru')).toBe(true)
})

it('normalizes only explicit JSON payloads without changing quoted signs, exponents or trailing commentary',async()=>{
 const {normalizeJsonAnswer,wantsJsonAnswer}=await import('../electron/task-language')
 expect(wantsJsonAnswer('Ответь только JSON вида {...}')).toBe(true)
 expect(wantsJsonAnswer('Summarize this JSON file.')).toBe(false)
 expect(normalizeJsonAnswer('{"delta":+5,"text":"a: +7","values":[+1, 2e+3]}')).toBe('{"delta":5,"text":"a: +7","values":[1, 2e+3]}')
 expect(normalizeJsonAnswer('{"id":"+7","text":"\\\"+2"}')).toBe('{"id":"+7","text":"\\\"+2"}')
 expect(normalizeJsonAnswer('{"delta":+4} trailing')).toBe('{"delta":+4} trailing')
})

it('flags explicit unambiguous numeric sort errors only',async()=>{
  const {jsonOrderIssue}=await import('../electron/task-language')
  const rows='[{"size":12},{"size":100}]'
  expect(jsonOrderIssue('Ответь только JSON по убыванию size',rows)).toContain('largest first')
  expect(jsonOrderIssue('JSON only, sorted by size ascending',rows)).toBeUndefined()
  expect(jsonOrderIssue('JSON only, sorted by size descending',rows)).toContain('largest first')
  expect(jsonOrderIssue('JSON only, sorted by size descending','{"a":'+rows+',"b":[]}')).toBeUndefined()
  expect(jsonOrderIssue('по убыванию size',rows)).toBeUndefined()
})

it('keeps verified bibliography entries without exempting ordinary English sentences in discussion',async()=>{
  const {citedTitleLiterals,taskAnswerLanguageIssue,preservesAnswerPayload}=await import('../electron/task-language')
  const titles=['A brief review of hypernetworks in deep learning','Scalable and Efficient Continual Learning From Demonstration via a Hypernetwork']
  const text='В отчёт вошли работы\n1. **'+titles[0]+'**\n2. Scalable and Efficient Continual Learning From Demonstration'
  const literals=citedTitleLiterals(text,titles)
  expect(literals).toEqual([titles[0],titles[1].split(' via ')[0]])
  expect(taskAnswerLanguageIssue(text,'ru',literals)).toBe(false)
  expect(preservesAnswerPayload(text,'В отчёт вошли работы',literals)).toBe(false)
  const other=text+'\n3. This paper is missing from the list.'
  expect(taskAnswerLanguageIssue(other,'ru',citedTitleLiterals(other,titles))).toBe(true)
  expect(citedTitleLiterals('1. '+titles[0]+' is in the report.',titles)).toEqual([])
})
