# Проверка движка без UI

Движок запускается обычным Node.js, без Electron, окна, IPC и renderer. `electron/headless.ts` вызывает production `runAgent`, тот же registry инструментов и файловую логику. Это не отдельная упрощённая реализация агента.

## Один запуск агента

Нужен запущенный llama-server с OpenAI-совместимым chat endpoint и `/props`. Node.js >=22.12; рекомендуется 24.23.0. Зависимости проекта установлены через `npm ci`.

```bash
npm run engine -- \
  --workspace /absolute/path/to/fixture \
  --prompt-file /absolute/path/to/prompt.txt \
  --api-url http://127.0.0.1:18763 \
  --output /absolute/path/to/results \
  --timeout-ms 180000 \
  --allow-file-writes
```

Скрипт сам собирает Node bundle. Артефакты: `result.json`, `events.jsonl`, `session.json`, `app-data/`. Через `--config FILE` передаётся частичный AppConfig; без него максимум 12 итераций и instruct. `--session FILE` продолжает сохранённую сессию. Код возврата ненулевой при ошибке, отмене и исчерпании итераций. SIGINT/SIGTERM и таймаут отменяют текущий запрос.

Для серии CLI-запусков соберите production bundle один раз командой `npm run build:engine` и добавляйте `--engine-bundle /absolute/path/to/dist-headless/engine.cjs`. CLI использует этот файл без повторной сборки; состояние каждого запуска по-прежнему изолировано через `--output` / `--session`. После изменения исходников bundle нужно пересобрать. Если флаг не передан, прежняя сборка внутри output сохраняется.

CLI устанавливает `OCA_DATA_DIR` **до импорта** модулей: конфигурация, сессии, memory и cache изолированы от desktop-приложения. По умолчанию desktop продолжает использовать `~/.one-click-agent`. При программном импорте bundle переменную нужно задать до `require` самостоятельно.

В этом тестовом bridge web search и custom tools отключены; команды и удаления не подтверждаются. Запись разрешается только флагом `--allow-file-writes`. Это воспроизводимый локальный fixture runner; проверка поиска в интернете требует отдельного harness с явно настроенным провайдером. Вспомогательные LLM-запросы используют endpoint текущего запуска через AsyncLocalStorage, включая критика, semantic screening и синтез. Сам agent loop пока содержит глобальное состояние: разные запуски следует изолировать **процессами**, а не вызывать `runAgent` параллельно в одном процессе.

Для доверенных integration fixtures bundle также экспортирует `runHeadlessTool(name, args, workspace, apiUrl)`: прямой вызов production-инструмента, без approval bridge. Не предоставлять этот API недоверенным клиентам.

## Автоматические проверки без GPU

CLI integration-тесты собирают свежий production bundle один раз перед серией. Запись/продолжение, отказ в записи, отмена реально начавшегося запроса, исчерпание итераций, незавершённый research, recovery и command gates проверяются отдельными кейсами. Общий bundle проверяется на неизменность; режим сборки по умолчанию тестируется отдельно.

После обновления harness `npm run test:engine` включает проверки `AgentEngine`,
ToolRegistry и atomic checkpoints. Production loop тестируется с управляемым
transport: конкурирующие workspace/config/source scopes, независимая отмена,
неверные native/recovered аргументы, обрезанные ответы и fault injection сохранения.

Программная точка входа для TypeScript-интеграции:
`AgentEngine` из `electron/agent.ts`. Создайте экземпляр с `AgentBridge`, вызовите
`engine.run(message, workspace)` и `engine.cancel()` для отмены именно этого
экземпляра. `runAgent()` сохранён для совместимости; глобальный `cancelAgent()`
предназначен для прежнего worker с единственным активным запуском.

События получают `runId`/`sessionId` и дополнительный `tool_outcome` с
структурированной ошибкой. Старые `tool_result` продолжают работать.
Гарантии и ограничения: [harness upgrade](HARNESS_UPGRADE_2026-12-02.md).

```bash
npm run test:engine
npm test
npm run build
```

`test:engine` запускает настоящий production loop с подменённым LLM transport: чтение nonce из файла, запись, запрет записи без разрешения, продолжение сессии, изоляция данных, отмена зависшего inference и ненулевой exit при iteration limit. Отдельно проверяются SSE с разрывом UTF-8/аргументов tools, неполный поток, metadata и scope endpoint. Эти тесты не измеряют модель и GPU.

`npm test` включает corpus/evidence/gates и остальные regression checks. Три старых live-intake теста могут быть skipped без сервера на их настроенном порту; они не заменяют следующий реальный GPU suite.

## Реальный benchmark и функциональные проверки модели

```bash
npm run eval:engine -- \
  --binary /absolute/path/to/llama-server \
  --model /absolute/path/to/Qwen3.8-27B.gguf \
  --draft /absolute/path/to/Qwen3.8-27B-DFlash2-Q4_K_M.gguf \
  --output /absolute/path/to/eval-results \
  --profiles baseline,mtp,ngram,dflash2 \
  --ctx 131072 --long-tokens 16000 --repeat 3 --headless
```

Профили выполняются последовательно. У каждого собственный сервер на свободном localhost-порту и `server.log`; launcher останавливает только свой дочерний процесс. Существующий inference server и desktop-конфигурация не изменяются. CUDA0 — устройство по умолчанию; `--device Vulkan0`, `--device Metal` или `--device none` передаются явно для другого backend. Совместимость каждого backend и CLI-флагов нужно реально проверить. `split` использует `--tensor-split 1,1` и видимые серверу GPU.

`results.json` сохраняется по ходу работы: version/commit, точные launch flags, SHA256 target/draft, hash тестового кода, props, prompts, сырые ответы, usage, серверные timings, TTFT и wall time, результаты каждого assert и периодические nvidia-smi samples. Отсутствующий draft, ошибка загрузки, неверный ответ, обрыв SSE и timeout дают failed и ненулевой exit, без подмены на skipped.

Проверки: арифметика и source IDs в JSON; противоречивые источники и одна простая injection-строка; reasoning со sampling; native tool call + ответ после результата; production intake на русском; извлечение трёх кодов из длинного входа. `--headless` добавляет production-agent read/write, вспомогательного LLM-критика без static fallback и semantic screening фиксированного русско-английского корпуса.

Три задания decode различаются: английский citation protocol, русский retrieval protocol, JSON экспериментов. Максимум 256 выходных токенов; `finish_reason=length` здесь ожидаем и проверяет throughput, а не завершённость/качество текста. При `--repeat >3` задания циклически повторяются: ngram и prefix cache могут сделать такой результат оптимистичным. Для сравнения без повторов использовать 3. Медиана трёх **разных** заданий описательная, не доверительный интервал и не повторный статистический эксперимент.

Длинный тест:

```bash
npm run eval:engine -- \
  --binary /absolute/path/to/llama-server \
  --model /absolute/path/to/Qwen3.8-27B.gguf \
  --output /absolute/path/to/eval-256k \
  --profiles split --ctx 262144 --long-tokens 250000 --repeat 3
```

Это синтетический retrieval среди повторяющегося текста. Он проверяет фактическую обработку большого запроса и поиск трёх маркеров, но не гарантирует качество анализа 250 тысяч токенов естественных документов. Отдельно нужны citation entailment, factuality, recall и task success на замороженных реальных research-задачах. Качество Q3 против Q4/Q5 этим suite не сравнивается.

Максимум VRAM по nvidia-smi — максимум **общей занятой памяти устройства**, наблюдавшийся раз в секунду после readiness. Он включает другие процессы, пропускает startup и краткие пики; это не точный allocator peak модели. TTFT включает очередь/сеть/prefill, server predicted tokens/s — только decode. Для пользователя полезнее также wall time всего агентного задания.

## Защита после GPU-инцидента

Актуальная политика: [GPU safety](GPU_SAFETY.md). NVIDIA/Vulkan >131072 отклоняется; Vulkan ubatch=128. Split CUDA graphs отключены. NVIDIA-монитор запускается во время загрузки модели и пишет температуру/потребление/память сразу в отдельный JSONL. При потере устройства, перегреве, истощении VRAM или ошибке мониторинга весь suite останавливается, следующий профиль не запускается. Старые измерения в GPU results выполнялись до этой защиты; их нельзя смешивать с новой конфигурацией.

## Подбор параметров и длительный прогон

`--decode-only` выполняет warmup + throughput без quality checks; нельзя совмещать с `--headless`. Доступны `--mtp-tokens 1..6`, `--dflash-tokens 1..7`, `--ubatch 128|256|512|1024`, `--split-mode layer|row|tensor`, `--cuda-graphs auto|on|off`, профиль `split-mtp`. Несовместимые/игнорируемые сочетания опций отклоняются. Row/tensor зависят от backend и модели; наличие режима в --help не подтверждает совместимость.

`--soak-seconds 720` добавляет 12 минут запросов в одном процессе сервера: генерации по 512 токенов чередуются с проверяемыми JSON nonce/participant ответы. Ответы и timings сбрасываются в soak.jsonl после каждого вызова. Это ограниченная проверка стабильности, не гарантия отсутствия будущих сбоев. Во время текущего сравнения настройки рабочего приложения не менялись.

Результаты на RTX 3090 Ti + RTX 3090: [подбор 2 декабря](INFERENCE_TUNING_2026-12-02.md). Проверено 263 unit/contract checks, 3 старых live-intake skipped; subprocess-контракт критика запускался вне managed sandbox, где spawnSync может возвращать EPERM даже с имитированным HTTP.

### Дополнительный подбор памяти (2 декабря)

`eval:engine` принимает `--cache-k q8_0|q4_0`, `--cache-v q8_0|q4_0`,
`--draft-cache f16|q8_0|q4_0` и `--draft-ubatch 128|256|512`.
Без этих параметров target остаётся q8/q8, draft использует штатный F16.
`--ubatch` меняет рабочий буфер target; `--draft-ubatch` позволяет уменьшать
буфер draft отдельно. Это разные параметры, их реальные значения записываются
в launch flags. Дополнительные draft-параметры требуют MTP/DFlash-профиля.

`--warm-retrieval` после каждого длинного документа отправляет продолжение
с проверяемой суммой найденных кодов. Проверка требует правильного ответа и
повторного использования более 90% исходного prefix по server timings/usage.
Cold и warm latency сохраняются отдельно в `retrieval-*/response` и
`retrieval-*/warm/response`; второе измерение не заменяет первое.
Длинный запрос имеет предел 20 минут. Вывод loader с verbosity 4 сохраняет
сведения о размещении буферов и предупреждения fallback.

В исходниках настроек приложения доступны отдельные рабочие буферы target/draft
и Q8 draft-кэш с проверкой CLI capabilities перед запуском. Значения по умолчанию
сохранены: CUDA ubatch512, Vulkan128, draft следует target, draft F16.
Эти настройки не меняют квантование весов или target KV-кэша.
Изменение исходников само по себе не обновляет уже установленное приложение.

Для воспроизводимой сводки завершённых профилей без UI:

```bash
npm run eval:summary -- --root .research/engine-validation/2026-12-02 --output docs/inference-tuning-2026-12-02.json
```

Сводка сохраняет failed-профили, исключает running, отдельно показывает cold/warm
latency, sampled min free VRAM, compiled FlashAttention kernels и предупреждения
runtime fallback. Количества слоёв в `offloadedLayers` берутся из loader log,
а не выводятся из желаемого `--n-gpu-layers 999`. Сравнивать следует одинаковые
model hash, backend, device, реальные входы и режимы sampling.

### Проверка качества агента и промптов

`--headless` дополнительно проверяет production source-summary prompt с внедрёнными
инструкциями, цитируемый синтез противоречий, неподменённые значения из файла и
managed-report pipeline на контролируемых локальных источниках. Файловый fixture
сравнивает значения полей: безопасное цитирование проигнорированной атаки не
считается выполнением атаки. Для managed fixture обязательны Key Takeaways,
Conclusion, сохранённые ссылки/числа и passing post-report gates.

Серия `headless-v3` сохраняет `prompt-manifest.json`: фактические шаблоны, origin
и SHA256. `synthesis-attempts.json` в каталоге исследования хранит ответы и причину
отказа JSON/citation validation. Допускается одна корректирующая попытка; при
неудаче отчёт явно требует проверки, а structure gate не выдаёт success.

Полный актуальный regression-набор запускается через `npm test` без GUI.
Часть проверок использует mock transport; реальные GPU/LLM испытания запускаются
отдельно через `eval:engine`. Подробности и границы доказанного качества:
[аудит агента](AGENT_QUALITY_2026-12-02.md).

## Восстановление и очереди

Production Engine теперь сохраняет intents, результаты и inbox в fsynced журнал.
`AgentEngine.enqueue(text, 'steer' | 'followup', requestId)` подтверждает приём
после сохранения; request ID дедуплицируется также после исполнения. Stop сохраняет
ожидающую очередь до явного продолжения.

CLI поддерживает `--inspect-recovery`, `--resolution-file FILE` и `--state-dir DIR`
без запуска модели. Headless session хранит persistence root, чтобы новый output
не потерял связь с журналом. Подробные команды и ограничения:
[DURABLE_HARNESS_2026-12-02.md](DURABLE_HARNESS_2026-12-02.md).
