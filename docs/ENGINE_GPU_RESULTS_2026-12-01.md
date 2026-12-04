# Предварительные реальные GPU-тесты 1 декабря 2026

Стенд: NVIDIA RTX 3090 Ti + RTX 3090, driver 570.211.01. Target — установленный `Qwen3.8-27B-UD-Q3_K_XL.gguf`, 13441059904 bytes. Это Q3; сравнения качества с Q4/Q5 не было. Изолированная официальная CUDA-сборка llama.cpp b12900 / commit 441d04598.

## Короткая генерация

Финальный fair suite `b12900-q3-final`: три разных задания, greedy, по 256 выходных токенов, окно 131072, одна RTX 3090 Ti. Серверная медиана decode по этим трём заданиям:

- Baseline: 47.90 ток/с.
- MTP, draft 2: 80.63 ток/с.
- Ngram-mod: 49.73 ток/с.
- DFlash2, draft 7: 113.13 ток/с.

45 checks в этой серии прошли; они включали throughput/warmup, JSON, противоречия и простой injection fixture, reasoning/sampling, native tools, production intake, synthetic retrieval ~16K. Baseline дополнительно прошёл production-agent read/write без UI. Эти checks не являются 45 независимыми quality benchmarks и не подтверждают общее качество research.

Тексты MTP/DFlash2 местами отличались от baseline даже при greedy; точная эквивалентность не установлена. Ngram в предварительном тесте с повторением одинакового задания разгонялся из-за обучения на предыдущем выводе; эти завышенные результаты не использовались как сравнение на новых задачах.

## Контекст

Baseline на одной GPU правильно извлёк три маркера из входов 15758, 59768 и 119762 токена. Время полного запроса: 11.25, 51.59 и 134.06 секунды соответственно. Это повторяющийся синтетический текст, не тест анализа естественных документов такого размера.

Baseline split на двух GPU, окно 262144: успешно обработан вход 249794 токена; prompt processing 217.63 с, полный запрос 219.63 с. Запуск DFlash2 split на таком же входе был **прерван** около 22:49; считать его успешным нельзя. Диагностика: [GPU incident](GPU_INCIDENT_2026-12-02.md).

В ранних exploratory запусках были ошибки: неоднозначный source-ID fixture, затем реальный выход intake maxSources=250 за лимит 200. Fixture уточнён; bounds перенесены в backend/shared module и проверены regression/live suite. Исходные failed reports сохранены, они не заменялись successful reports.

Артефакты: `.research/engine-validation/b12900-q3-final/results.json`, `b12900-q3-baseline/results.json`, `b12900-q3-split-256k/results.json`. Сводка: `docs/engine-gpu-results-2026-12-01.json`. VRAM samples были общей памятью устройств с периодом 1 с после readiness, без измерения точного allocator peak и температур. Новый harness сохраняет расширенную телеметрию непрерывно.

Продолжение с подбором draft length, устройств, split modes и стабильностью: [замеры 2 декабря](INFERENCE_TUNING_2026-12-02.md). Команды: [headless testing](HEADLESS_ENGINE_TESTING.md).
