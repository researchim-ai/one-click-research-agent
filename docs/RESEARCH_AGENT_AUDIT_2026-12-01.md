# Аудит исследовательского агента и инференса Qwen3.8-27B

Дата проверки: 1 декабря 2026. Цель продукта: универсальный локальный агент; 2×RTX 3090 — одна из целевых конфигураций, а не обязательное оборудование.

## Что проверено и где границы проверки

Изучены исходная архитектура, entry points React/Electron/worker, lifecycle сессий, agent loop, схемы/исполнение инструментов, поиск и full-text recovery, corpus/screening, evidence/gates/report, память/retrieval, загрузка GGUF и llama.cpp, конфигурация/настройки, сборка и существующие тесты. Проверены ключевые ветки и зависимости перечисленных модулей. Это статический аудит с локальными regression-проверками, а не доказательство отсутствия всех ошибок. Скомпилированные dist/release/main.js и node_modules не считались самостоятельным исходным кодом.

В исходном состоянии: 215 passed, 3 skipped. После изменений: 240 passed, 3 skipped; production build прошёл. Встроенный Node Electron 34.5.8 (20.19.1) загружает jsdom в локальном smoke test. Установленный GUI не проверен.

Обновление после статического аудита: GPU доступны при запуске вне sandbox. Выполнены реальные CUDA-тесты baseline/MTP/ngram/DFlash2, production-agent без UI и обработка входа 249794 токена на двух GPU. Оборудование оказалось RTX 3090 Ti + RTX 3090. Точные результаты, ограничения качества и воспроизведение: [реальные GPU-тесты](ENGINE_GPU_RESULTS_2026-12-01.md), [headless harness](HEADLESS_ENGINE_TESTING.md). Ранние выводы о недоступности GPU относились только к sandbox и были ошибочно приняты за ограничение хоста.

## Главный вывод

Главные ограничения качества сейчас — не размер модели: статус supported без проверки entailment, непроверенные цитаты и смешение abstract/full-text. Главные ограничения скорости — ошибки чтения метаданных/планирования, spill на CPU, повторный prefill и множество синхронных действий. Увеличение окна само по себе эти проблемы не исправит.

## Карта системы

1. React renderer: src/App.tsx и components обеспечивают workspace/editor/chat, настройку модели, intake, библиотеку исследований, выбранные источники, dashboard и timeline. useAgent хранит UI-сессии/очередь/stream; useRunActivity строит timeline; useEditor и useResizable управляют редактором/layout.
2. IPC: electron/preload.ts и src/env.d.ts связывают renderer с main. electron/main.ts управляет окнами, handlers, моделью, worker, watchdog и persistence.
3. Runtime: agent-worker.ts получает снапшот config/session и запускает agent.ts. Agent строит system prompt, считает бюджет, сжимает историю, стримит LLM, исполняет tools, фиксирует sources и обновляет research workflow.
4. Planning: research-presets.ts, research-profiles.ts, research-skills.ts и prompts/* задают роли/инструкции; planner.ts хранит plan.md. research-intake-parse.ts и src/utils/research-intake.ts преобразуют запрос в параметры исследования.
5. Discovery: tools.ts + query-router.ts + searxng.ts обращаются к web/arXiv/OpenAlex/Crossref/Semantic Scholar/PubMed/bioRxiv/Hugging Face. search-sources.ts ограничивает разрешённые connectors; sources.ts преобразует текстовые ответы в SourceTracker.
6. Corpus/read: corpus.ts отвечает за IDs/dedup/ranking/screening/selection; tools.ts содержит OA resolution, full-text batch и evidence extraction wrappers; url-fetch.ts, document-parser.ts, url-health.ts, host-resilience.ts и search-cache.ts обслуживают загрузку и устойчивость.
7. Evidence/report: evidence.ts хранит claims/passages; quality-gates.ts проверяет готовность; research-workflow.ts и research-context.ts ведут стадии/состояние/tail. research-resume.ts восстанавливает run; research-audit.ts создаёт аудит исследования. tools.ts генерирует синтез; export-report.ts экспортирует; idea-scout.ts создаёт карточки идей.
8. Memory: memory.ts хранит findings; knowledge-index.ts делает chunks/BM25/vector/RRF; embed.ts запускает отдельный CPU embedding server. sub-researcher.ts — ограниченный собственный LLM loop, не полноценный независимый runtime.
9. Inference: model-manager.ts скачивает/выбирает веса; gguf.ts читает metadata; resources.ts выбирает quant/layers/context/backend; server-manager.ts ставит/запускает/восстанавливает llama-server. Добавлены inference-options.ts и llama-release.ts для проверяемых опций и выбора release assets.
10. Supporting: git.ts, terminal-manager.ts, screenshot.ts, ts-service.ts, py-resolve.ts, recent-workspaces.ts поддерживают рабочее окружение. vite.config.ts собирает renderer/main/worker/preload; electron-builder.yml и build/* пакуют приложение.

Путь результата: запрос → intake/spec → план → discovery → dedup/screen → full text → evidence → gates → synthesis/report → экспорт. Артефакты run лежат в .research/<run>/; глобальная конфигурация, модели, сессии, кэш и память — в ~/.one-click-agent/.

Дополнение: [DFlash 2, DSpark, EAGLE-4 и другие методы](DFLASH_AND_INFERENCE_METHODS_2026-12-01.md). Проверка DFlash расширена после основного аудита; актуальное состояние новых опций описано там.

## Актуальные направления инференса

Проверено по первоисточникам на дату аудита. Совместимость с конкретной установленной сборкой и весами надо подтверждать отдельно.

- Qwen3.8-27B использует гибридную архитектуру: 64 блока, full attention через 4 блока, 4 KV-heads и head_dim 256. Родной максимум — 262144. Это важно для KV-калькулятора. [Официальная конфигурация Qwen](https://huggingface.co/Qwen/Qwen3.8-27B/raw/main/config.json).
- MTP проверяет несколько draft-токенов основной моделью. В приложении добавлен opt-in; начальная длина — 2, доступно 1..6. Нужны MTP-веса и совместимый backend. Unsloth описывает дополнительные расходы памяти и ускорения на своих измерениях; переносить эти цифры на 3090 без теста нельзя. [Руководство MTP](https://unsloth.ai/docs/models/mtp).
- Unsloth сообщил об обновлении Dynamic V3.1 11 ноября; локальный старый GGUF автоматически от этого не меняется. Нужны revision/hash и сравнение качества. Их руководство также описывает reasoning_effort и расширение окна через YaRN. [Руководство Qwen3.8](https://unsloth.ai/docs/models/qwen3.8).
- llama.cpp поддерживает speculative decoding, cache/checkpoint настройки, Flash Attention, типы KV и серверные timings. Выбор опций зависит от сборки/backend. Добавленные опции проверяют --help; остальные нельзя включать универсальным списком флагов. [Документация llama-server](https://github.com/ggml-org/llama.cpp/tree/master/tools/server).
- vLLM/SGLang разумно сравнивать как дополнительные backend для GPU-сервера; это отдельный адаптер, а не обязательная замена portable llama.cpp. Проверять надо именно Qwen3_5 architecture, MTP, tools, prefix-cache и ограничения памяти. [Поддерживаемые модели vLLM](https://docs.vllm.ai/en/latest/models/supported_models/), [speculative decoding vLLM](https://docs.vllm.ai/en/latest/features/speculative_decoding/).
- NVFP4 — кандидат для поддерживаемого оборудования и kernel/backend, а не универсальная рекомендация для Ampere 3090. На 3090 сначала сравнить существующие GGUF Q4/Q5/Q6. [Поставка NVFP4 от Unsloth](https://huggingface.co/unsloth/Qwen3.8-27B-NVFP4).

За пределами родного контекста YaRN требует отдельной проверки качества извлечения/синтеза. В этой серии изменений автоматический предел остался родным: не обещаем качественный 1M только потому, что сервер способен выделить память.

## Память и 2×3090: расчёт, не benchmark

Оценка только attention KV для Qwen3.8-27B: 16 attention layers × 4 KV-heads × 256 × 2 (K+V) × 1.0625 bytes = 34816 bytes/token для q8_0. Отсюда приблизительно 2.125 GiB на 65536, 4.25 GiB на 131072, 8.5 GiB на 262144. F16 примерно в 1.88 раза больше. Не включены recurrent state, checkpoints, compute buffers, MTP, веса и запас драйвера.

Для вашей пары 3090 сравнить четыре кандидата: Q4 на одной карте с 32K/64K; Q4 на двух с 128K/256K; Q5/Q6 на двух с тем же фиксированным prompt; затем MTP off/on при draft=1/2/3/4. Это кандидаты на измерение, а не гарантированные оптимальные режимы. Модель может помещаться в суммарную VRAM и всё равно упереться в первую карту или межкарточную шину. Нужны фактические свободная VRAM, RAM, PCIe/NVLink topology и allocations.

Продуктовая политика: автоматически предлагать скорость/баланс/качество/контекст; выбирать стабильную точку по измерениям и сохранять результат по hardware fingerprint. На слабом компьютере использовать меньшую модель/квант и retrieval; на Apple — правильный Metal/unified-memory бюджет; на AMD — измеренный Vulkan/ROCm профиль. Это ещё не полностью реализовано.

## Как измерять

Добавлен scripts/benchmark-inference.mjs. Запускать при остановленном исследовании на уже работающем сервере:

```bash
node scripts/benchmark-inference.mjs --prompt-file ./research-prompt.txt --repeat 3 --max-tokens 512 --output ./benchmark-q4-mtp-off.json
```

Файл prompt должен содержать один и тот же репрезентативный вопрос и источники. Отдельно повторить с другой конфигурацией сервера. Скрипт не скачивает веса и не меняет сервер. Он сохраняет /props, TTFT до первого generated content/reasoning, wall time, usage, server timings при наличии и тексты ответов. Первый запрос не объявляется cold: состояние кэша неизвестно. Repeated-prefix — оптимистичный сценарий; continuation добавляется только после завершённого видимого ответа. Общая скорость и server decode speed различаются. Сравнение tokens/s без проверки ответа не оценивает качество.

Проверять 8K/32K/64K/128K/256K реального токенизированного prompt, а не одинаковое число символов. Для каждой точки нужны warmup, ≥3 повтора, p50/p95 TTFT, prefill/decode, пик VRAM/RAM, фактический offload, MTP acceptance, число ошибок tools и полнота citations. Для качества — passage retrieval в начале/середине/конце, многошаговый синтез, противоречия и cross-language evidence. Отдельно измерять весь research run, а не только генерацию.

## Приоритетный план

1. P0: evidence provenance/quote/entailment, честное разделение abstract/fulltext, защита всех путей. Это предшествует заявлениям о максимальном качестве.
2. P1: общий LLM client/scheduler, реальные token budgets, end-to-end cancellation, atomic persistence и run IDs.
3. P1: hardware adapter и autotune для CUDA/Metal/Vulkan/CPU; измерения на одной/двух 3090 и нескольких слабых системах. Текущие fixes — основа, а не завершённый autotuner.
4. P1: quality eval suite и installed-app smoke tests в CI. После них решать про preserved thinking, KV compression, larger context и backend swaps.
5. P2: рефакторинг монолитов, incremental retrieval, экспорт и диагностика продукта.

## Реестр находок

P0 — достоверность/границы/запуск; P1 — существенное качество, скорость, устойчивость; P2 — дальнейшая масштабируемость и продукт. «Исправлено» означает изменение исходников с локальной проверкой; «Добавлено» не означает подтверждённое GPU-ускорение.


### I01 · P0 · GGUF с большим словарём читался со сбитым смещением

Статус: **Исправлено**. Область: Инференс. Код: [electron/gguf.ts](../electron/gguf.ts).

Основание: readKV обрывал чтение массива на 100000; у Qwen словарь 248320. Следующий KV начинал читаться внутри массива.

Действие: Всегда потреблять весь массив; ограничивать только сохранённую часть. Добавлен бинарный regression fixture.

### I02 · P0 · Обычные Qwen3 ошибочно считались гибридными

Статус: **Исправлено**. Область: Инференс. Код: [electron/gguf.ts](../electron/gguf.ts).

Основание: Overrides qwen3/qwen3moe приписывали им только четверть KV-слоёв.

Действие: Оставить overrides только qwen35/qwen35moe; явные метаданные имеют приоритет.

### I03 · P0 · Оценки разных моделей использовали общую архитектуру

Статус: **Исправлено**. Область: Инференс. Код: [electron/resources.ts](../electron/resources.ts).

Основание: evaluateVariants применял один getArch ко всему каталогу; fallback описывал 35B MoE. У 27B 64 слоя, у fallback было 40.

Действие: Ввести fallback по семейству и передавать архитектуру через весь расчёт; сбрасывать устаревшие метаданные после ошибки загрузки.

### I04 · P0 · Резерв VRAM не вычитался из бюджета KV

Статус: **Исправлено**. Область: Инференс. Код: [electron/resources.ts](../electron/resources.ts).

Основание: gpuReserveMb проверялся как порог, но остаток для KV включал его обратно.

Действие: Вычитать резерв из доступной памяти; добавить резерв на дополнительные GPU. Это всё ещё оценка, нужна калибровка по аллокатору.

### I05 · P1 · Занятая RAM считалась доступной

Статус: **Исправлено**. Область: Инференс. Код: [electron/resources.ts](../electron/resources.ts).

Основание: Планировщик использовал ramTotalMb вместо ramAvailableMb.

Действие: Использовать доступную RAM; на Linux брать MemAvailable с учётом освобождаемого файлового кэша.

### I06 · P1 · Автоматический контекст вытеснял вычисления на CPU

Статус: **Исправлено**. Область: Инференс. Код: [electron/resources.ts](../electron/resources.ts).

Основание: Hybrid-поиск максимизировал ctx независимо от числа GPU-слоёв.

Действие: После достижения 32K предпочитать больше GPU-слоёв. Явный запрос большего контекста сохраняет право использовать CPU.

### I07 · P1 · Выбор кванта предпочитал большой Q8 со spill на CPU

Статус: **Исправлено**. Область: Инференс. Код: [electron/resources.ts](../electron/resources.ts).

Основание: Высокий quality имел приоритет, даже когда более компактный квант полностью помещался на GPU.

Действие: Сначала искать полностью GPU-резидентный 27B от 4 бит с 32K. Окончательный выбор скорости/качества должен опираться на измерения.

### I08 · P1 · Linux/NVIDIA автоматически выбирал Vulkan

Статус: **Исправлено**. Область: Инференс. Код: [electron/resources.ts](../electron/resources.ts).

Основание: Linux-ветка всегда использовала ubuntu-vulkan-x64 для GPU.

Действие: Предпочитать CUDA, разрешать текущие minor-версии; сохранять fallback Vulkan/CPU.

### I09 · P0 · latest release может не содержать бинарников

Статус: **Исправлено**. Область: Инференс. Код: [electron/server-manager.ts](../electron/server-manager.ts).

Основание: Проверенный GitHub latest v1.1.0 содержал nightly-tag.txt; прежний загрузчик искал в нём архивы.

Действие: Если архивов нет, искать опубликованный релиз с бинарниками; не считать marker-only релиз рабочей сборкой.

### I10 · P0 · getModelPath мог вернуть другую установленную модель

Статус: **Исправлено**. Область: Инференс. Код: [electron/model-manager.ts](../electron/model-manager.ts).

Основание: После неуспешного поиска выбранного семейства метод возвращал первый GGUF в директории.

Действие: Возвращать null, если выбранный квант/семейство отсутствует.

### I11 · P1 · MTP не был доступен

Статус: **Добавлено**. Область: Инференс. Код: [electron/inference-options.ts](../electron/inference-options.ts).

Основание: В запуске не было speculative decoding.

Действие: Добавлены opt-in draft-mtp и 1..6 draft-токенов, проверка --help, ограничение Qwen3.8-27B и дополнительный резерв памяти. Реальная совместимость конкретного GGUF проверяется запуском, ускорение пока не измерено.

### I12 · P1 · Глубина reasoning была неуправляемой

Статус: **Добавлено**. Область: Инференс. Код: [electron/config.ts](../electron/config.ts).

Основание: Были только thinking/instruct; не было low/medium/xhigh.

Действие: Добавлены настройки в UI и запросах/шаблоне сервера. Для вспомогательных вызовов добавлено reasoning_effort=none. Нужна live-проверка на установленной сборке.

### I13 · P1 · Не было воспроизводимого замера prefill/decode

Статус: **Добавлено**. Область: Инференс. Код: [scripts/benchmark-inference.mjs](../scripts/benchmark-inference.mjs).

Основание: UI показывал оценку по символам и полному времени ответа.

Действие: Добавлен benchmark: TTFT, wall time, usage, серверные timings, повторный prefix и continuation. В agent-debug добавлены usage/timings; live UI пока остаётся приблизительным.

### I14 · P1 · Metal и AMD не представлены корректно в планировании памяти

Статус: **Нужно внедрить**. Область: Инференс. Код: [electron/resources.ts](../electron/resources.ts).

Основание: detectGpus использует nvidia-smi; AMD определяется булевым флагом. Apple Silicon не получает VRAM/Metal-представления и попадает в CPU-планировщик.

Действие: Backend adapter для CUDA/Metal/Vulkan/ROCm/CPU. На Apple считать unified memory единым пулом; на AMD читать устройства и доступную VRAM. Проверять реальный offload по логам.

### I15 · P1 · Статические размеры квантов и приближённая память

Статус: **Нужно внедрить**. Область: Инференс. Код: [electron/resources.ts](../electron/resources.ts).

Основание: Каталог хранит sizeMb; нет tensor-level allocation, размера recurrent-state/checkpoints и activation workspace.

Действие: Читать фактические размеры весов/тензоров; dry-run и измерение KV/state/compute buffers. Сохранять измеренный профиль по GPU/backend/build/model hash.

### I16 · P1 · Рекомендации ещё не учитывают стоимость decode

Статус: **Нужно внедрить**. Область: Инференс. Код: [electron/resources.ts](../electron/resources.ts).

Основание: Числовой quality — ручной рейтинг; модель пропускной способности памяти и шины отсутствует.

Действие: Показывать Pareto-варианты: скорость, баланс, качество, большой контекст; не называть Q8 автоматически лучшим во всех задачах.

### I17 · P1 · Для multi-GPU CUDA graphs всегда отключены

Статус: **Нужно внедрить**. Область: Инференс. Код: [electron/server-manager.ts](../electron/server-manager.ts).

Основание: usingMultiGpu безусловно выставляет GGML_CUDA_DISABLE_GRAPHS=1.

Действие: Добавить управляемый auto/on/off и autotune. На 2×3090 сравнить один GPU, split, graphs on/off; сохранять проверенную настройку с учётом PCIe/NVLink.

### I18 · P1 · Вспомогательные LLM-запросы конкурируют с основной KV-историей

Статус: **Нужно внедрить**. Область: Инференс. Код: [electron/tools.ts](../electron/tools.ts).

Основание: screening, synthesis и review обращаются к тому же серверу с другими system prompts; один slot не гарантирует сохранность всех prefix.

Действие: Общий scheduler: пакетировать вспомогательные задачи; проверить cache-ram/checkpoints для гибридной архитектуры. Отдельная малая модель — только если выигрыш покрывает расходы RAM/VRAM.

### I19 · P1 · Preserved thinking теряется при сохранении истории

Статус: **Нужно внедрить**. Область: Инференс. Код: [electron/agent.ts](../electron/agent.ts).

Основание: stripThinking удаляет reasoning перед записью assistant history.

Действие: Сделать ограниченный опциональный reasoning_content с правильным шаблоном, replay и бюджетом. Сравнить успешность длинных tool-цепочек и рост контекста.

### I20 · P1 · Подсчёт контекста не соответствует chat template

Статус: **Нужно внедрить**. Область: Инференс. Код: [electron/agent.ts](../electron/agent.ts).

Основание: countContextTokensAccurate токенизирует искусственные role-теги; после 48000 символов вообще использует эвристику.

Действие: Считать результат apply-template с tools и реальными special tokens. Бюджетировать одним объектом: system + history + tools + tail + output + safety.

### I21 · P1 · Transient tail по умолчанию до 12000 токенов

Статус: **Нужно внедрить**. Область: Инференс. Код: [electron/config.ts](../electron/config.ts).

Основание: Состояние пересобирается каждый ход; в append-only history прошлый transient tail не фиксируется. Это ограничивает prefix reuse.

Действие: Адаптивные 2K/4K/8K с priority pack: blockers, новые evidence, следующий шаг. Не урезать без проверки recall и корректности; сначала измерить prefill.

### I22 · P1 · Обновления весов не версионируются

Статус: **Нужно внедрить**. Область: Инференс. Код: [electron/model-manager.ts](../electron/model-manager.ts).

Основание: Скачивание привязано к имени файла; нет manifest с HF revision/hash и профиля кванта.

Действие: Хранить repo/revision/SHA256/размер/шаблон/MTP capabilities. Обновлённый файл с прежним именем должен обнаруживаться; не перекачивать десятки ГБ без необходимости.

### I23 · P2 · KV q8_0, batch/ubatch и threads фактически жёсткие

Статус: **Нужно внедрить**. Область: Инференс. Код: [electron/server-manager.ts](../electron/server-manager.ts).

Основание: q8_0 K/V в планировщике, GPU batch=2048/ubatch=512; threads — половина логических ядер.

Действие: Профили по backend и архитектуре; CPU topology и отдельные prefill threads; сравнение f16/q8, batch/ubatch по TTFT и VRAM. Более агрессивный KV — только после long-context eval.

### I24 · P1 · Установщик проверяет --version, а не GPU-инференс

Статус: **Нужно внедрить**. Область: Инференс. Код: [electron/server-manager.ts](../electron/server-manager.ts).

Основание: verifyBinary может пройти и при нерабочем offload; обновление распаковывается в существующий каталог.

Действие: Staging-директория + checksum + GPU smoke test + atomic promotion/rollback; проверка min driver/CUDA. Fallback должен явно сообщать об изменении backend.

### R01 · P0 · supported не означает, что источник подтверждает claim

Статус: **Нужно внедрить**. Область: Доказательства. Код: [electron/evidence.ts](../electron/evidence.ts).

Основание: supportedStatus принимает любое непустое sourceIdxs/corpusIds/sourceUrls. verifyClaims проверяет ссылки и confidence, не семантическое следование.

Действие: Разделить linked/extracted/verified/contested; разрешать verified только после проверки существования источника, passage и entailment. Финальные выводы должны ссылаться на verified evidence.

### R02 · P0 · Цитата может пройти без проверки присутствия в источнике

Статус: **Нужно внедрить**. Область: Доказательства. Код: [electron/evidence.ts](../electron/evidence.ts).

Основание: recordEvidence сохраняет произвольный quote; repairEvidenceQuotes пропускает строки с уже заданной цитатой.

Действие: Проверять нормализованное точное совпадение, страницу/абзац/offset и source hash. Автоподобранный passage — кандидат, не подтверждение вывода.

### R03 · P0 · Abstract-only может засчитываться как full-text read

Статус: **Нужно внедрить**. Область: Доказательства. Код: [electron/tools.ts](../electron/tools.ts).

Основание: В Europe PMC fallback oa.kind=abstract также вызывает markCorpusItemRead(...,read); gates считают read как полный текст.

Действие: Хранить accessLevel=metadata/abstract/fulltext и проверять его в coverage/report. Нельзя засчитывать длинную аннотацию за прочитанную статью.

### R04 · P1 · Порог длины не распознаёт настоящий полный текст

Статус: **Нужно внедрить**. Область: Доказательства. Код: [electron/tools.ts](../electron/tools.ts).

Основание: Direct fetch с достаточным числом символов становится read; это может быть landing page/меню/anti-bot.

Действие: Оценка структуры документа, boilerplate ratio, DOI/title match, sections и extraction confidence. Подозрительное содержимое отправлять на fallback.

### R05 · P1 · Contradictions не обрабатываются как самостоятельный результат

Статус: **Нужно внедрить**. Область: Доказательства. Код: [electron/quality-gates.ts](../electron/quality-gates.ts).

Основание: claim_support трактует status!=supported как blocker, включая contested.

Действие: Разрешать честные conflicting findings с двумя источниками и описанием различий методов/популяций. Не заставлять агента превращать противоречие в support ради gate.

### R06 · P1 · Генератор мог использовать устаревшие gates

Статус: **Исправлено**. Область: Доказательства. Код: [electron/tools.ts](../electron/tools.ts).

Основание: Наличие snapshot проверялось, но latestQualityGateFailure возвращал null для stale snapshot, пропуская генерацию.

Действие: Требовать свежий snapshot до generate_evidence_report; regression проверяет изменение evidence после gates.

### R07 · P1 · Свежесть gates не охватывает все входы

Статус: **Нужно внедрить**. Область: Доказательства. Код: [electron/quality-gates.ts](../electron/quality-gates.ts).

Основание: isQualityGateSnapshotFresh сравнивает только corpus и evidence, не plan/report/thresholds.

Действие: Ввести fingerprint всех входов, версии правил и run spec. Gate snapshot должен быть связан с конкретной ревизией report.

### R08 · P1 · Проверки формы отчёта подменяют проверку содержания

Статус: **Нужно внедрить**. Область: Доказательства. Код: [electron/quality-gates.ts](../electron/quality-gates.ts).

Основание: final_report_structure считает длину, заголовки, строки таблиц и наличие слов limitations; report_citation_coverage считает evidence quotes, не реальные claims в report.

Действие: Claim extraction из финального отчёта → evidence graph, проверка чисел/единиц/ссылок, unsupported-claim rate и citation entailment. Форматные проверки оставить вспомогательными.

### R09 · P1 · Автоматическая отметка плана может не соответствовать источникам claim

Статус: **Нужно внедрить**. Область: Доказательства. Код: [electron/quality-gates.ts](../electron/quality-gates.ts).

Основание: reconcilePlanFromEvidence требует существования assignedRead и числа supported claims по item, но не гарантирует, что claims относятся именно к этому прочитанному источнику.

Действие: Вычислять coverage по join planItem → verified claim → выбранный/read corpus item. Пересчитывать и регрессии, а не только монотонно ставить done.

### R10 · P1 · Проверка URL смешивает недоступность и отсутствие источника

Статус: **Нужно внедрить**. Область: Доказательства. Код: [electron/url-health.ts](../electron/url-health.ts).

Основание: Timeout/403/429 становятся dead; healthCache не имеет TTL.

Действие: Отдельные unavailable/rate_limited/blocked/not_found; Retry-After и TTL. Ссылка жива не означает, что её содержание поддерживает вывод.

### A01 · P1 · Runtime разделяет состояние между module globals

Статус: **Нужно внедрить**. Область: Оркестрация. Код: [electron/agent.ts](../electron/agent.ts).

Основание: currentBridge, workspace, activeSessionId, cancellation и policy глобальны. Main разрешает только один run; этот инвариант легко нарушить при развитии.

Действие: Объект AgentRunContext, runId/sessionId во всех events и callbacks, отдельный scheduler, запрет реентерабельности на уровне worker.

### A02 · P1 · Нет общей отмены для всей работы

Статус: **Нужно внедрить**. Область: Оркестрация. Код: [electron/tools.ts](../electron/tools.ts).

Основание: Синхронные subprocess, sleepSync и sync network wrappers блокируют worker; AbortSignal основного stream их не останавливает.

Действие: Передавать общий AbortSignal во все tools и дочерние процессы; async spawn/fetch; завершать дерево процессов и pending approvals.

### A03 · P1 · Многие независимые загрузки идут последовательно

Статус: **Нужно внедрить**. Область: Оркестрация. Код: [electron/tools.ts](../electron/tools.ts).

Основание: readFullTextBatchTool перебирает selected источники с await по одному; smartSearch также обходит источники последовательно.

Действие: Ограниченный пул 2..4 сетевых запросов, host-aware throttling и shared rate limiter; отдельно сериализовать LLM, чтобы не разрушать KV prefix.

### A04 · P1 · Sub-researcher имеет собственный неполный протокол

Статус: **Нужно внедрить**. Область: Оркестрация. Код: [electron/sub-researcher.ts](../electron/sub-researcher.ts).

Основание: budgetTokens объявлен, но не используется; нет AbortSignal/timeout и общий query schema не отражает все инструменты.

Действие: Общий LLM client/tool registry/budget; вынести поиск в async tools; не увеличивать число LLM slots вслепую.

### A05 · P1 · Search recovery может расширять оговорённые пользователем даты

Статус: **Нужно внедрить**. Область: Оркестрация. Код: [electron/quality-gates.ts](../electron/quality-gates.ts).

Основание: Инструкция в selected_corpus_minimum предлагает widen/shift/drop strict_date_range при недостатке источников.

Действие: Никогда автоматически не ослаблять явный scope. Дополнительный исторический контекст хранить отдельно и не учитывать в target corpus.

### A06 · P1 · Дата 2024–2026 жёстко прописана в checkpoint

Статус: **Нужно внедрить**. Область: Оркестрация. Код: [electron/agent.ts](../electron/agent.ts).

Основание: planApproved inject требует search с 2024-2026 date range независимо от пользовательского запроса.

Действие: Брать даты из ResearchRunSpec; relative windows вычислять по пользовательскому часовому поясу и текущей дате.

### A07 · P1 · Много prompt nudges вместо единого исполнителя workflow

Статус: **Нужно внедрить**. Область: Оркестрация. Код: [electron/agent.ts](../electron/agent.ts).

Основание: forceScreenBacklog, duplicate guards, supervisor directives и state guidance частично дублируют управление стадиями.

Действие: Детерминированные transitions с предусловиями и структурированными tool results. LLM решает содержательные подзадачи; stage scheduler выбирает допустимое действие.

### A08 · P2 · Критик и синтез получают усечённый материал

Статус: **Нужно внедрить**. Область: Оркестрация. Код: [electron/tools.ts](../electron/tools.ts).

Основание: llmReportSynthesis берёт первые 60 claims и максимум 8000 символов; source summaries также используют короткие выдержки.

Действие: Иерархический синтез по вопросам/claims с отбором passage, проверкой полноты и последующим cross-section review. Не заменять простым увеличением окна.

### D01 · P1 · JSON/JSONL перезаписываются неатомарно

Статус: **Нужно внедрить**. Область: Хранение и поиск. Код: [electron/agent.ts](../electron/agent.ts).

Основание: saveSession использует writeFileSync и проглатывает ошибки; корпус/план/evidence также имеют отдельные записи.

Действие: Atomic temp+rename, версионирование, контроль ревизий или SQLite transactions. Сбой записи должен стать видимой ошибкой, а не потерей памяти.

### D02 · P1 · Повторная индексация добавляет дубли и устаревшие chunks

Статус: **Нужно внедрить**. Область: Хранение и поиск. Код: [electron/knowledge-index.ts](../electron/knowledge-index.ts).

Основание: indexText вызывает appendChunks без удаления прежних chunks того же docId.

Действие: Upsert по docId + content hash; удалять прежние версии. Привязать vector к embed model/version и tokenizer.

### D03 · P2 · Каждый retrieval перечитывает и ранжирует весь индекс

Статус: **Нужно внедрить**. Область: Хранение и поиск. Код: [electron/knowledge-index.ts](../electron/knowledge-index.ts).

Основание: searchHybrid читает JSONL, пересчитывает BM25 stats, cosine для всех vectors и сортировки.

Действие: Incremental BM25 + vector index/SQLite; reranker, multilingual retrieval и отдельная оценка recall. Хранить source offsets и версию документов.

### D04 · P1 · Память хранит выводы без обязательной provenance

Статус: **Нужно внедрить**. Область: Хранение и поиск. Код: [electron/memory.ts](../electron/memory.ts).

Основание: Finding не требует source IDs, дат применимости, confidence или версии источника; loadPriorKnowledge берёт последние символы.

Действие: Provenance-bearing memory, query-relevant retrieval, TTL для временных фактов, invalidation при опровержениях. Разделить факты, гипотезы и пожелания пользователя.

### D05 · P1 · Cache key объединял разные case-sensitive URL

Статус: **Исправлено**. Область: Хранение и поиск. Код: [electron/search-cache.ts](../electron/search-cache.ts).

Основание: makeKey переводил все строковые параметры в lowercase, включая path/query URL.

Действие: Сохранять регистр строк; нормализацию выполнять по конкретному типу параметра.

### D06 · P2 · Дисковый search cache растёт без compaction

Статус: **Нужно внедрить**. Область: Хранение и поиск. Код: [electron/search-cache.ts](../electron/search-cache.ts).

Основание: MAX_ENTRIES ограничивает Map, persist всегда append JSONL.

Действие: Периодическая атомарная compaction, лимит байтов, LRU/TTL и invalidation по fetch parser/schema version.

### S01 · P0 · Файловая граница допускала соседний каталог с общим префиксом

Статус: **Исправлено**. Область: Безопасность. Код: [electron/tools.ts](../electron/tools.ts).

Основание: assertInWorkspace проверял startsWith(ws), что разрешало workspace-outside; realpath не проверялся.

Действие: Path.relative boundary + realpath существующего родителя; регрессионные проверки sibling и symlink. Это исправляет данный guard, но не заменяет OS sandbox.

### S02 · P1 · Research-модули имеют свои неполные файловые проверки

Статус: **Нужно внедрить**. Область: Безопасность. Код: [research-paths.ts](../research-paths.ts).

Основание: resolveResearchDir проверяет lexical path; другие чтения localPath не используют общий realpath guard.

Действие: Единый filesystem capability layer для всех модулей, IPC, parsing/export и download destinations; adversarial tests на symlink/TOCTOU.

### S03 · P1 · Shell и custom tools не изолированы от ОС

Статус: **Нужно внедрить**. Область: Безопасность. Код: [electron/tools.ts](../electron/tools.ts).

Основание: execSync выполняет shell, regex blacklist не даёт sandbox; customTool подставляет args прямо в командную строку.

Действие: Argv-based command templates, per-tool capabilities и OS sandbox. Сетевой контент не должен приобретать право запускать команды.

### S04 · P1 · Fetch и screenshot не ограничивают private-network destinations

Статус: **Нужно внедрить**. Область: Безопасность. Код: [electron/url-fetch.ts](../electron/url-fetch.ts).

Основание: Есть произвольные HTTP URL и redirects; не обнаружена общая destination policy для всех redirect hops.

Действие: Политика http/https, localhost/private ranges и редиректов; лимит потоковых байтов до полной загрузки и отмена. Local sources должны разрешаться явно.

### S05 · P1 · Источник может содержать инструкции для агента

Статус: **Нужно внедрить**. Область: Безопасность. Код: [prompts/system.default.md](../prompts/system.default.md).

Основание: Сетевой текст возвращается как tool content; shell/write tools доступны в том же agent loop. Одних prompt инструкций для изоляции недостаточно.

Действие: Метка untrusted provenance, разделение read-only researcher и executor, запрет изменения task policy из источника, red-team fixtures с injected tool calls.

### U01 · P1 · Events не привязаны к run/session

Статус: **Нужно внедрить**. Область: Продукт и проверка. Код: [electron/types.ts](../electron/types.ts).

Основание: AgentEvent не имеет runId/sessionId; useAgent обновляет текущий assistantRef по общему event stream.

Действие: Идентификаторы в каждом событии, отбрасывание устаревших событий при переключении сессии, тесты cancel/switch/restart.

### U02 · P2 · Экспорт теряет часть структуры отчёта

Статус: **Нужно внедрить**. Область: Продукт и проверка. Код: [electron/export-report.ts](../electron/export-report.ts).

Основание: Самописный Markdown→HTML не разбирает GFM-таблицы, а DOCX строится из простых paragraphs.

Действие: Общий Markdown AST для UI/PDF/DOCX с tables, links, citations, math; визуальные regression fixtures.

### U03 · P1 · Release pipeline не запускал unit tests

Статус: **Частично исправлено**. Область: Продукт и проверка. Код: [.github/workflows/release.yml](../.github/workflows/release.yml).

Основание: Workflow собирал и публиковал пакеты после npm ci без npm test.

Действие: Добавлен npm test во все три platform build jobs. Ещё нужны PR CI, installed-app smoke tests и тесты реального GPU backend.

### U04 · P1 · Нет eval-набора исследовательской достоверности

Статус: **Нужно внедрить**. Область: Продукт и проверка. Код: [tests/](../tests/).

Основание: Большинство тестов проверяет чистую логику; live intake skipped без сервера. Нет измеренного citation entailment, factuality, recall и task success.

Действие: Фиксированный multilingual набор scientific/web/reproducibility задач с эталонными passages. Отчёт по quality/time/VRAM на каждой комбинации model/build/quant.

### U05 · P2 · Idea Scout выдаёт ручные оценки как численные рейтинги

Статус: **Нужно внедрить**. Область: Продукт и проверка. Код: [electron/idea-scout.ts](../electron/idea-scout.ts).

Основание: novelty=85-i*6, feasibility=80-i*4, impact=75-i*3; это формулы по позиции, не анализ новизны.

Действие: Явно показывать heuristic status либо оценивать по рубрике с источниками, novelty search и confidence; не выдавать число за измерение.

### U06 · P2 · Крупные модули и устаревшая карта затрудняют развитие

Статус: **Нужно внедрить**. Область: Продукт и проверка. Код: [docs/PROJECT_MAP.md](../docs/PROJECT_MAP.md).

Основание: agent.ts ~4200 строк, tools.ts ~4800; карта говорит о ~2800 строках agent и 49 tools, текущие declarations больше.

Действие: Разделить llm client, context manager, scheduler, tool registry и connectors; генерировать inventory из registry. Добавить контрактные тесты IPC/tool schemas.


## Обновление 2 декабря

Выполнены реальные CUDA tuning и длительный прогон. Выбраны отдельные режимы для генерации и большого холодного входа. Добавлены CUDA graphs auto/on/off и атомарный выбор установленного бинарника. Найден и исправлен thinking-budget bug критика. Итоговые данные: [подбор inference](INFERENCE_TUNING_2026-12-02.md). Проверки: 263 passed, 3 skipped; production build прошёл.
