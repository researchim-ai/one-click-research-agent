# Инструменты по фазам и атомарный контекст

2 декабря 2026 года. Реализован следующий слой production Engine без зависимости от Pi runtime. Целевые ОС — Windows, Linux, macOS; код остаётся совместимым с Node 20.19.1 из нашего Electron.

## Активные схемы вместо всего каталога

`electron/tool-loadouts.ts` выбирает инструменты по research state, allowed actions и конкретным gate repairs. Чтение состояния, проверка gates и discovery остаются доступны; в чтении/evidence/repair сохранены необходимые инструменты восстановления. Когда фаза допускает поиск, доступны все разрешённые пользовательской source policy движки, а не только arXiv/OpenAlex из общего workflow hint.

В managed research модели больше не передаётся полный builtin catalog на каждом запросе. Для обычного чата с окном меньше 16384 включён небольшой файловый набор и discovery. Большие unmanaged chats сохраняют прежний полный набор.

`discover_tools` ищет возможность по query или exact tool_names, активируя до восьми схем. Модель получает имена/описания; полные аргументы доступны в tools следующего запроса. Инструмент не запускается самим discovery. После активации действуют те же JSON Schema, workspace/artifact guards, source whitelist и approvals.

Вызов deferred-инструмента до активации возвращает `inactive_tool` до approval и side effects. Внутри уже выданного batch сохраняется набор, на котором модель приняла решение; на следующей границе turn набор обновляется. Phase grants очищаются при смене фазы или policy. Непредставленные schema tools не являются способом обойти permission policy: модель может запросить инструмент, но его эффекты всё равно контролируются существующими guards.

Настройка `phaseToolLoadouts` по умолчанию true. Её можно выключить через config/CLI для сравнительного прогона. Это не отключает ограничения источников или approvals. Полный каталог в маленьком контексте может физически не поместиться; системные инструкции ради него не обрезаются.

Событие `tool_loadout` содержит phase, activeTools, deferredCount и UTF-8 schemaBytes фактически отрисованного tools JSON. Техническая метрика не создаёт лишний assistant bubble в UI.

## Измеренный размер каталога

Исходный builtin catalog: **64 инструмента / 36764 байта JSON**, web included, без custom tools и compact mode. Измерение active sets по всем workflow states сохранено в `.research/engine-validation/2026-12-02/tool-loadout-measurement/results.json`.

- INIT: **4 / 3334 байта**.
- PLANNED: **18 / 12833 байта**.
- CORPUS_READY: **22 / 14067 байт**.
- READING: **14 / 7695 байт**.
- EVIDENCE: **15 / 8577 байт**.
- GATES_PENDING: **7 / 4052 байта**.
- GATES_FAILED с общим набором repairs: **25 / 17130 байт**.
- GATES_PASSED: **7 / 4291 байт**.
- REPORT_READY: **11 / 6392 байта**.
- BLOCKED: **14 / 7500 байт**.

Это raw JSON bytes, а не измеренный token count и не обещание ускорения полного исследования. Смена набора может инвалидировать prefix cache, а discovery добавляет запросы; итоговую latency нужно сравнивать A/B на одинаковых задачах.

## Контекст как проекция целых обменов

`electron/context-projection.ts` выделяет assistant tool batch + соответствующие tool results как неделимую группу. Удаление старых частей истории не оставляет orphan tool results. Старые повреждённые или неоднозначные обмены превращаются в исторические наблюдения с неизвестным outcome; успешный эффект не выдумывается.

Защищаются системные сообщения, последний user request и последний tool exchange текущей задачи. Более старые группы удаляются с сохранением порядка. Новый независимый user request позволяет убрать большую историю предыдущей задачи. Функции не меняют входной transcript на месте.

Если обязательная часть не помещается, Engine сообщает `ContextBudgetError` вместо обрезки system policy или половины tool batch. Сжатие не удаляет внешние corpus/evidence/report artifacts и не переисполняет durable actions. Полный immutable архив всех исторических входов/выходов после завершения задачи этим пакетом не добавлен. Это не означает, что весь исходный текст или все исторические evidence IDs остаются в prompt: старые результаты могут сжиматься, а authoritative research state перечитывается из артефактов. Последний сохранённый exchange не режется при emergency projection.

Расчёт доступного output теперь учитывает active tool schemas, сообщения и свежий research tail. Нельзя принудительно выделять минимум 256 output tokens, если для них уже нет места.

## Исправления саммари и working memory

Убрана потенциально бесконечная итерация `recentStart++`, возникавшая при недостатке user turns. Граница выбирается по атомарным группам, а последний пользовательский запрос остаётся в recent partition.

Системный prefix сохраняется byte-for-byte. Автоматические working memory и summary добавляются как assistant observations; извлечённые сведения не превращаются в новые system instructions. Компакционный hint больше не становится последним user request.

`electron/context-summary.ts` ставит общий deadline на fetch и чтение body, поддерживает parent cancellation и очищает таймеры. Auxiliary thinking выключен; length-limited summary не принимается за завершённую память. Ошибка/таймаут не заменяют историю выдуманным summary.

Сведения «файл создан/прочитан» для working memory извлекаются только из сохранённых successful results. Denied, error и missing outcomes не повышаются до факта выполненного изменения.

## Фаза определяется артефактами

Реальный прогон выявил stale phase: прямые SDK tool calls создали отчёт с passing gates, но run.json оставался EVIDENCE. Сам агент discovery выполнил, однако тест отверг несогласованную фазу.

`refreshResearchRunSpec()` теперь сверяет phase и repair actions с артефактами на границе запроса. `REPORT_READY` требует отчёт и актуальные passing gates; изменение отчёта после gates возвращает `GATES_PENDING`. Сохраняется переход `artifacts_refreshed`.

Также `allowed_search_sources` добавлен в integrity gates. Даже многократное отсутствие прогресса не может превратить нарушение source whitelist в passing limitation.

## Проверки

Полная батарея и текущие результаты GPU записаны в `phase-tools-context-2026-12-02.json`. Проверены все workflow states, discovery без обхода source policy, approvals после активации, обновление каталога после plan_research, byte-identical system prefix, целые tool pairs, невозможный budget, повреждённая история и длинный single-user context.

Проверки окончательной версии: **375 passed / 3 skipped**, из них 31 новый тест; на встроенном в Electron **Node 20.19.1 — 55/55**. Production build, отдельный headless build и проверка четырёх публичных headless exports прошли. Три пропуска относятся к прежнему live intake endpoint на порту 7863.

Реальный headless-прогон Qwen Q3 + DFlash2 на **RTX 3090 / CUDA1**, context capacity **131072**: **17/17 cases passed**, итоговые gates тестового отчёта **19/19**, report **8850 characters**. Проверки retrieval использовали примерно 16k и 60k входных токенов; это не нагрузочный прогон полного окна 131k. Discovery case занял **12576 ms** и показал REPORT_READY: **11 tools / 6392 bytes → 12 / 6999** после активации find_files.

Новый real-model case `production-phase-tool-discovery` требует от Qwen подключить deferred find_files, найти контрольный *.audit-token, прочитать файл и вернуть точный nonce. До discovery find_files отсутствует в фазовом каталоге; после — присутствует.

Первый raw report сохранён как failed в `.research/engine-validation/2026-12-02/phase-context-final/`: прежние 16 cases passed, новый case выявил stale phase. Повтор окончательной версии сохраняется отдельно в `.research/engine-validation/2026-12-02/phase-context-release/`. Неудачный результат не удаляется и не смешивается с успешным.

Windows/macOS native CI остаётся подготовленной матрицей. Локальные проверки идут на Linux; полноценный UI e2e и независимый benchmark исследовательской точности этим пакетом не выполнены.

Следующий этап — provider adapters/versioned RPC и независимый корпус длинных research tasks с оценкой source validity, contradictions и semantic entailment.
