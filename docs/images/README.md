# Скриншоты интерфейса / Interface screenshots

Актуальная серия: **0.1.13**, снята **2026-12-06**, 1600 × 1000 px. Используется в `README.md` и `README_EN.md`.

Current set: **0.1.13**, captured **2026-12-06**, 1600 × 1000 px. Used by both READMEs.

- `workspace-agent.png` — вид «Агент», диалог и открытый итоговый отчёт. / Agent view, conversation, and the completed report.
- `workspace-editor.png` — вид «Редактор», дерево проекта, TypeScript и чат. / Editor view, project tree, TypeScript, and chat.
- `tool-activity.png` — компактные действия и раскрытая команда с текущим выводом. / Compact actions and an expanded command with progress output.
- `research-report.png` — просмотр отчёта с большим пространством для чтения. / Report preview with more space for reading.
- `setup-current.png` — подготовка модели, ресурсов, поиска и локального движка. / Model, resources, search, and runtime setup.

## Происхождение данных / Data provenance

Это захваты текущих React-компонентов приложения в отдельном Electron-окне, а не нарисованные макеты. IPC заменён на изолированный адаптер для воспроизведения состояния: скриншоты не запускают модель, команды обучения, загрузку весов или изменения пользовательских файлов.

These are captures of the application's current React components in a separate Electron window, not illustrated mockups. An isolated IPC adapter replays state; taking screenshots does not launch a model, training commands, weight downloads, or changes to user files.

Исследовательские экраны используют сохранённые результаты реального локального прогона Qwen4 Q3_K_XL: тема Reinforcement Learning, период 2026-11-06…2026-12-06, 30 кандидатов, 13 отобранных и прочитанных источников, 12 источников в отчёте. Сам отчёт загружен из полученного `report.md`. Путь рабочего пространства заменён на `/projects/local-agent`. Эти кадры показывают сохранённый результат, а не работающий в момент съёмки сервер.

Research views use saved results from a real local Qwen4 Q3_K_XL run: Reinforcement Learning, 2026-11-06…2026-12-06, 30 candidates, 13 selected and read sources, and 12 sources presented in the report. The report content comes from the resulting `report.md`. The workspace path is replaced with `/projects/local-agent`. These views replay a saved result, not a server running during capture.

Работа с кодом и командами показана на демонстрационном проекте с отметкой внизу экрана. Его код, прогресс и сообщения иллюстрируют интерфейс и не являются результатом отдельного реального обучения или benchmark. Экран подготовки воспроизводит выбранную конфигурацию оборудования; показанный размер контекста не является измерением её производительности.

Code and command views use a demonstration project, labeled at the bottom of the screen. Its code, progress, and messages illustrate the interface; they are not results of a separate real training run or benchmark. Setup replays a hardware configuration; its displayed context size is not a performance measurement.

## Обновление / Updating

Снимайте текущие компоненты при согласованном размере окна. Проверяйте кадры визуально: файл действительно открыт, текст читается, нет ошибок рендера или персональных данных. При смене версии обновляйте обе README и описание происхождения данных.

Capture current components at a consistent window size. Inspect every image: the intended file must be open, text readable, and rendering errors and personal data absent. Update both READMEs and this provenance note when the set changes.

Старые изображения `starting.png`, `new-research-dialog.png`, `deep-research-progress.png`, `report.png` и `research-library.png` оставлены для совместимости со старыми ссылками; главные README их больше не используют.

Legacy images are retained for existing links; the main READMEs no longer reference them.
