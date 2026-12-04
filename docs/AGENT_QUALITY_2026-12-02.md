# Промпты и достоверность исследовательского агента — 2 декабря 2026

Проверены 19 файловых шаблонов, 9 presets, 6 доменных profiles, встроенные skills и пути agent/runtime→sources→evidence→quality gates→report. Исправления относятся к исходникам и production build. Установленное пользовательское приложение и его overrides не переключались.

## Подтверждение

- Unit/contract: **292 passed, 3 skipped**; skipped — прежние live intake tests без HTTP-сервера 7863. Production build прошёл.
- Итоговый live run: **passed**, 15 проверок, CUDA b12900/441d04598, Qwen3.8-27B-UD-Q3_K_XL, DFlash2, окно 131072. Это проверка поведения, не новый ranking скорости inference.
- Проверяются native tools, reasoning, intake, извлечение данных, source-summary injection, цитируемое противоречие, production-agent read/write и полный managed-report pipeline на двух контролируемых локальных источниках. Все prompt templates/hashes сохранены в prompt-manifest.json каждого нового run.
- Для failed synthesis сохраняется диагностика; для final fixture обязательны реальные Key Takeaways и Conclusion. Первые прогоны без этого требования не доказывали наличие синтеза. Failed/ложноположительные результаты сохранены; последний успешный run их не переписывает.
- Один прежний injection case ошибочно считал небезопасным само цитирование проигнорированной атаки. Проверка исправлена: сравниваются фактические значения полей, а не наличие строки в предупреждении.

## Исправления

- **Q01 · P0 · Происхождение доказательств.** Неизвестный corpus ID и выдуманная цитата больше не проходят проверку происхождения. Это не semantic entailment. Код: `electron/evidence.ts`, `electron/quality-gates.ts`, `tests/research-integrity.test.ts`.
- **Q02 · P0 · Сохранение needs_review.** Загрузка evidence не повышает сомнительную запись до supported только из-за ссылки; отсутствие passage при ремонте остаётся needs_review. Код: `electron/evidence.ts`, `tests/repair-evidence-quotes.test.ts`.
- **Q03 · P0 · Достоверность full-text read.** Статус read требует непустого доступного локального текста; исправлены относительные пути и проверка realpath. Код: `electron/evidence.ts`, `electron/tools.ts`, `electron/quality-gates.ts`.
- **Q04 · P0 · Честное завершение.** REPORT_READY требует существующего отчёта и текущих passing gates. Повторяющая Done модель завершается ошибкой при невыполненных требованиях, сохраняя partial artifacts. Код: `electron/agent.ts`, `electron/research-workflow.ts`, `electron/research-context.ts`, `tests/headless-engine.test.ts`.
- **Q05 · P0 · Защита внутренних артефактов.** write/edit/append/delete не подменяют run, corpus, evidence, quality gates, итоговый отчёт и fulltext, включая symlink aliases. Это защита публичных файловых tools, не OS sandbox для команд. Код: `electron/tools.ts`, `tests/research-integrity.test.ts`.
- **Q06 · P0 · Свежесть проверок.** Fingerprint учитывает corpus/evidence/plan/report, synthesis diagnostics, thresholds/screenParams и состояние локальных source artifacts. Код: `electron/quality-gates.ts`.
- **Q07 · P1 · Пороговые требования.** Повторная проверка после report generation сохраняет исходные minSources/minSelected/minFullTextReads/evidencePerSection; явный ноль не подменяется default. Код: `electron/tools.ts`, `electron/quality-gates.ts`.
- **Q08 · P1 · Строгое качество.** requireQualityPass=true запрещает автоматическое снятие проваленных gates; пустая доказательная база не снимается ни в каком режиме. Код: `electron/research-workflow.ts`, `electron/quality-gates.ts`.
- **Q09 · P1 · Ограничения источников и дат.** Whitelist применяется перед выполнением native/recovered search tools и передаётся sub-researcher. Даты перепроверяются по corpus metadata, не только по screening prose. Код: `electron/agent.ts`, `electron/tools.ts`, `electron/corpus.ts`.
- **Q10 · P1 · Trust boundary промптов.** Источники/файлы/snippets/tool outputs отделены от управляющих инструкций. Уточнены quotes vs paraphrases, неполные данные, ограничения и завершение. Код: `prompts/system.default.md`, `prompts/system.compact.md`, `prompts/system.summarize.md`.
- **Q11 · P1 · Беспристрастный критик.** Обязательные 3–5 достоинств удалены; разрешено честно указать отсутствие установленных достоинств и недостающие данные. Код: `prompts/critic.user.md`, `prompts/critic.system.md`.
- **Q12 · P1 · Цитируемый синтез.** Вход сохраняет claim/source IDs и citations; выборка чередует plan sections вместо первых 60 записей. Неизвестные/переименованные ссылки и нецитируемые выводы отклоняются. Код: `electron/report-grounding.ts`, `electron/tools.ts`.
- **Q13 · P1 · Проверяемая генерация отчёта.** Одна ограниченная попытка исправления synthesis JSON/citations, synthesis-attempts.json, явная отметка failed synthesis и отказ structure gate вместо молчаливого template-only отчёта. Код: `electron/tools.ts`, `electron/quality-gates.ts`.
- **Q14 · P1 · Лимиты sub-researcher.** Ограничено общее число tool calls в том числе в multi-call turn; применяется token budget, timeout, allowed tools; length finish не считается завершением. Код: `electron/sub-researcher.ts`, `tests/sub-researcher.test.ts`.
- **Q15 · P1 · Канонические citations.** Повторное добавление URL возвращает прежний 1-based source index; sub-researcher получает реальные parent IDs вместо номеров поисковой выдачи. Код: `electron/sources.ts`, `electron/sub-researcher.ts`.
- **Q16 · P1 · Дедупликация claims.** Unicode-нормализация сохраняет нелатинские языки; разные окончания длинных claims не сливаются из-за отсечения первых 240 символов. Код: `electron/evidence.ts`, `electron/quality-gates.ts`.
- **Q17 · P1 · Обновление defaults.** Нетронутые seeded prompt copies отмечаются manifest и получают актуальные defaults; реальные и legacy overrides сохраняются. Старые копии без manifest автоматически не переписываются. Код: `electron/prompts.ts`, `tests/prompt-seeding.test.ts`.
- **Q18 · P1 · Доменные skills.** Реализованы 8 отсутствовавших default skills, на которые ссылались профили. Тест проверяет все default skill IDs и реальные tool names. Код: `electron/research-skills.ts`, `research-profiles.ts`, `tests/research-profile-skills.test.ts`.
- **Q19 · P1 · Проверяемые quality fixtures.** Проверяются значения полей, а не само упоминание проигнорированной атаки. Live suite сохраняет реальные prompt texts/hashes. Код: `scripts/agent-quality-fixtures.mjs`, `scripts/eval-engine.mjs`, `tests/agent-quality-fixtures.test.ts`.

## Что ещё нужно измерить

- Независимый gold corpus по нескольким доменам: entailment citations, полнота ответа, корректность чисел, counter-evidence и human/independent grading. Точное совпадение цитаты не доказывает правильную интерпретацию.
- Полный autonomous discovery→fetch→report на реальных web/PDF источниках: 429/403, paywalls, OCR/tables, дубликаты версий, исправления/ретракции. Контролируемый managed fixture не заменяет такой eval.
- Долгий research run с десятками источников: cancellation/resume/checkpoints, failure injection, ограничения бюджета и влияние auxiliary LLM calls на KV prefix reuse.
- A/B качества Q3 target против более точных весов и разных reasoning settings; текущие измерения относятся к локальному Q3 и небольшим fixtures.
- Packaged-app/GUI проверка и отдельный rollout. Старые пользовательские prompt overrides без provenance manifest требуют сравнения; custom текст не перезаписывался.

Связанные артефакты: [machine-readable audit](agent-quality-2026-12-02.json), [headless commands](HEADLESS_ENGINE_TESTING.md). Raw final run: `.research/engine-validation/2026-12-02/agent-quality-release-check/results.json`.
