# Улучшение harness после сравнения с Pi

Первый пакет внедрения, 2 декабря 2026 года. Изменён production-путь Electron/worker и headless; Pi не добавлен как runtime dependency. Его Node requirement не требует обновлять наш Electron для этих изменений.

## Внедрено

### Изоляция исполнения

`AgentEngine` в `electron/agent.ts` владеет активным запуском и предоставляет `run(message, workspace)`, `cancel()` и `isRunning`. Существующий `runAgent()` сохранён как совместимая обёртка.

Research state, bridge, cancellation, tokenizer availability/calibration, оценочный коэффициент, context cache и compaction cooldown перенесены в отдельный `AgentRunState` через AsyncLocalStorage. Конфигурация клонируется на входе и доступна вспомогательным инструментам через отдельный async scope. Исходный config cache больше не перезаписывается каждым агентом.

Сохраняется переходный proxy для существующих research policies: он адресует состояние текущего async run. Это ещё не полное разделение большого `agent.ts` на пакеты и не provider abstraction.

Source trackers получают namespace workspace, включая случай копии одного session ID в другом workspace. Внешний потребитель может вызвать `getSourceTracker(sessionId, canonicalWorkspace)`; внутри агента namespace устанавливается автоматически.

Одновременный запуск одной сессии, а также одного managed research directory из двух сессий запрещён в пределах процесса. Это не межпроцессная distributed lock. Разные workspace и сессии могут работать независимо. Корреляция событий: `runId`, `sessionId`.

### Контракты инструментов

`electron/tool-registry.ts` компилирует схемы один раз на запуск. AJV 6.14.0 добавлен как прямая runtime dependency (ранее присутствовал транзитивно); он совместим с текущим Node runtime приложения.

Native и восстановленные текстовые вызовы проходят одну границу валидации/политики/approval/исполнения. Проверяются зарегистрированное имя, object root, declared types, required, enum и остальные ограничения схемы. Не включены coercion, подстановка defaults и удаление свойств. Лишние поля отвергаются, если схема задаёт `additionalProperties: false`; существующие открытые схемы не были молча ужесточены.

Неизвестный/отключённый инструмент и неверные аргументы не должны запускать обработчик. Для native пути валидация также предшествует runtime preprocessing и auto-verification. Native и recovered результаты получают дополнительное событие `tool_outcome` с `content`, `isError` и `errorCode`; прежние `tool_result` сохранены для UI.

Компактные model-facing schemas теперь сохраняют enum, items и другие ограничения; сокращаются описания. Раньше в свойствах оставался преимущественно type, что подталкивало модель к аргументам, которые новый валидатор обязан отвергнуть.

### Обрезанные ответы и отмена

Ответ с `finish_reason=length` не исполняет инструменты, даже если отдельный tool call выглядит синтаксически завершённым. Удалено восстановление с записью частичного write/edit из обрезанного JSON. Модель получает указание повторить действие меньшими шагами.

При дедупликации native batch в историю записывается только сохраняемый batch: runtime больше не оставляет call IDs без результатов из-за удаления одинаковых действий перед исполнением.

Отмена принадлежит экземпляру. Она прерывает pending model stream и ожидание approval. Позднее одобрение после остановки не запускает действие. Worker очищает ожидающие approval callbacks. Headless timeout использует `engine.cancel()`, а не глобальную отмену всех запусков.

Ограничение: отмена не обещает откат уже выполненного действия или немедленное прерывание любого работающего sync/async tool. Для такого контракта нужны отдельные abort capabilities и idempotency каждого инструмента.

### Сохранение

`electron/atomic-file.ts`: уникальный staging-файл в той же директории, запись и fsync payload, rename, best-effort fsync директории. При отказе до rename предыдущий checkpoint остаётся доступен; staging очищается при обычном исключении. Ошибки production session save больше не подавляются; main возвращает ошибку, если финальный checkpoint не сохранён.

Debounce больше не имеет единственного общего pending slot: каждый workspace/session сохраняется отдельно. Headless использует ту же реализацию atomic replace.

Это атомарность **одного файла**, а не транзакция сессии + corpus + evidence + gates. Сбой питания, поведение сетевой FS и внешние побочные эффекты требуют дополнительных гарантий. Durable task journal и автоматический replay этим пакетом не реализованы.

## Проверки

Полный прогон после изменений: **307 passed, 3 skipped**, 43 test files passed, 1 skipped. Три существующих live intake tests пропущены из-за отсутствия сервера на стандартном порту 7863; отдельный GPU regression использует собственный порт. Тест критика с дочерним процессом требует запуска вне sandbox, ограничивающего его с EPERM.

Добавлено 15 проверок в `tests/agent-runtime.test.ts`, `tests/tool-registry.test.ts`, `tests/atomic-file.test.ts`:

- два настоящих production loops с barrier, разными workspace/config/endpoints и одинаковым скопированным session ID;
- независимые источники и события;
- отмена одного stream без отмены соседа, session lease;
- invalid native/recovered calls без approval и записи;
- остановка при pending approval и игнорирование позднего одобрения;
- отказ от исполнения length-limited generation;
- сохранение enum/items в компактных схемах;
- сохранение call/result pairing после dedup;
- независимые debounced checkpoints;
- вложенные async config scopes;
- injected rename failure: предыдущий файл цел, ошибка surfaced, повтор сохраняет данные;
- проверка строгого registry contract, cancellation и ошибок обработчика;
- schema-aware XML recovery сохраняет строковые ID и JSON-текст без смены типа.

Команды:

```bash
npm test -- --reporter=dot
npm run build
npx vitest run tests/agent-runtime.test.ts tests/tool-registry.test.ts tests/atomic-file.test.ts
```

Production build прошёл. Два реальных GPU прогона прошли **16/16** каждый; последний использует окончательный engine bundle. В managed fixture post-report gates: **19/19**. Это контролируемые fixtures, а не общий benchmark качества. GPU regression и окончательный build result фиксируются в `harness-upgrade-2026-12-02.json`. Raw GPU output: `.research/engine-validation/2026-12-02/harness-p0-final/results.json`. Предыдущие 15/15 real cases из раннего prompt audit не выдаются за результат этого пакета.

## Следующие части архитектуры

1. Durable task journal с атомарными переходами, persisted inbox и явной политикой replay. Fault injection между intent, side effect и checkpoint; никаких слепых повторов GPU device fault или внешних действий.
2. Steering/follow-up API и UI, с пересчётом policy/gates при изменении требований. Текущая форма чата пока сохраняет прежнюю очередь сообщений.
3. Активные tools по фазам, deferred discovery и ограниченное параллельное I/O. Оценивать по реальным prompt tokens, cache hit, turn count, total time и research quality, а не только размеру JSON.
4. Отдельные context/provider interfaces и версионированный RPC; убрать оставшийся compatibility proxy по мере выделения research policies.
5. Независимый research A/B benchmark на одинаковой модели и backend. Этот пакет не устанавливает преимущество в tok/s или общей точности исследований.

Первичное сравнение с Pi остаётся историческим срезом **до** внедрения: `PI_HARNESS_COMPARISON_2026-12-02.md`.
