# Выпуск 0.1.15

[Release desktop apps](../.github/workflows/release.yml) запускается при отправке тега `v0.1.15`. Для новой версии сначала обновите номер в `package.json`, `package-lock.json`, обоих README и `CHANGELOG.md`. Команда `npm run release:check` проверяет их согласованность.

| Платформа | Файлы релиза | Локальная сборка на целевой ОС |
| --- | --- | --- |
| Windows x64 | Setup EXE и Portable EXE | `npm run package:win -- --publish never` |
| Linux x64 | AppImage и DEB | `npm run package:linux -- --publish never` |
| macOS 13+ на Apple Silicon | DMG | `npm run package:mac -- --publish never` |

## Отправка на сборку

Проверьте изменения и создайте коммит в ветке выпуска. Коммит, тег и отправку выполняет пользователь. Пример для ветки `dev` после коммита всех нужных файлов и до создания тега.

```bash
git status --short --branch
GITHUB_REF=refs/tags/v0.1.15 npm run release:check &&
git tag -a v0.1.15 -m "v0.1.15" HEAD &&
git push --atomic origin HEAD:refs/heads/dev refs/tags/v0.1.15
```

Отправка ветки запускает Engine compatibility. Для проверки сборки без публикации можно вручную запустить Release desktop apps на ветке через [GitHub Actions](https://github.com/researchim-ai/one-click-research-agent/actions).

## Публикация

В каждом задании упаковки запускаются тесты. После сборки проверяются Electron, встроенный движок и терминал. В Windows дополнительно проверяются установка, повторный запуск Portable, llama-server и локальный поиск.

При запуске на теге GitHub Actions публикует [релиз](https://github.com/researchim-ai/one-click-research-agent/releases/tag/v0.1.15) только после успеха всех трёх платформ. Если хотя бы один из пяти пакетов для текущего тега отсутствует или пуст, публикация останавливается. Описание остаётся пустым. Диагностические журналы доступны отдельно в Actions.

Сборки Windows и macOS не подписаны сертификатами разработчика. Нотаризация macOS не выполняется.

## История исправлений сборки

0.1.12 устраняет ложные Windows CI timeouts в первых production-loop тестах: локальный лимит этих кейсов — 20 секунд, HTTP 400/500 разделены, Windows CI использует два test worker. Проверки no-retry и сохранения истории сохранены; production inference/retry policy не менялась.

Повторный headless timeout устранён структурно: один общий свежий production bundle для CLI-тестов вместо пересборки на каждом вызове, отдельные сценарии вместо шести последовательных процессов внутри одного лимита 30 секунд. Флаг `--engine-bundle FILE` доступен и в обычном CLI; режим без флага остаётся прежним.

0.1.12 исправляет постоянную блокировку после остановки по низкому резерву VRAM. Старые записи с точным шаблоном `GPU N: free VRAM X MiB < 256 MiB` распознаются отдельно от backend OOM. Обычные команды пользователя «Запустить» и «Перезапустить» сами перепроверяют старую остановку и снимают её для соответствующего профиля, если GPU готова; нужны >=2048 MiB на выбранных NVIDIA GPU и температура <85 °C. Реальные аппаратные/backend ошибки остаются заблокированы. Дополнительных кнопок и отдельного управления блокировками нет. После нового сбоя автоматический перезапуск не выполняется; реестр пользователя при разработке не очищается.

0.1.11 исправляет ошибки terminal smoke-test версии 0.1.10 и Windows-загрузку PTY в приложении. Checker запускает поставляемый executable; терминал проверяется интерактивным shell, вычисленным маркером и штатным exit 0. Windows загружает PTY с реального пути для worker_threads, macOS через ASAR для корректного spawn-helper. Helper получает 0755 при npm install и после staging, до подписи. Нативное выполнение на Windows/macOS должен подтвердить новый CI; платформенные fixture-тесты не заменяют его.

Upstream node-pty: [двойной .unpacked в пути macOS helper](https://github.com/microsoft/node-pty/issues/923), [отсутствующий execute bit](https://github.com/microsoft/node-pty/issues/919). В случае нового сбоя checker выводит `waiting-for-reply` или `waiting-for-exit`, PID, shell и хвост вывода. Smoke-test остаётся обязательным для релиза.

0.1.10 обновляет Electron до 45.6.1 (Node 24.23.0), electron-builder до 26.18.0 и @electron/rebuild до 4.2.1. Версии Electron и builder закреплены точно в package.json и lock-файле. Разработка требует Node >=22.12.0; рекомендуется Node 24.23.0. На Mac приложению требуется macOS 13+.

Релизная упаковка использует Node 24.23.0. Engine compatibility проверяет Node 22 и 24.23.0. Linux-раннеры устанавливают GCC/G++ 12 для нативных модулей Node 24; Windows использует образ с VS 2022 x64.

Повторный сбой Windows 0.1.9 исправлен чтением промптов и реестра без mtime-кэша; регрессия воспроизводит правки того же размера и времени файла. Новый builder сам выбирает нативный ARM64 FPM/Ruby для deb; выбор проверен через реальную функцию resolver с подменённым скачиванием. Установка системного FPM в CI больше не нужна. Исправлен await асинхронного clipboard.writeText. Остальные отправленные теги не меняются.

0.1.9 исправляет падения CI версии 0.1.8. Уже отправленный тег `v0.1.8` не переписывается. Linux/macOS получают явные цели в package scripts: одного `--arm64` недостаточно, когда YAML содержит собственные `target.arch`. План архитектур проверяется тестами через установленный electron-builder.

В Windows пять тестов падали до запуска fixture из-за `--import C:\…`: теперь передаётся `pathToFileURL(...).href`. В Linux ARM успешная сборка ARM64 переходила к лишней сборке x64 и падала на `g++ -m64`; явные CLI targets исключают добавление архитектур из YAML. Источник диагностики — [run v0.1.8](https://github.com/researchim-ai/one-click-research-agent/actions/runs/47328100375).

Источники конфигурации: [GitHub runner labels](https://docs.github.com/en/actions/reference/runners/github-hosted-runners), [electron-builder NSIS](https://www.electron.build/docs/nsis/), [portable options](https://www.electron.build/docs/api/electron-builder.interface.portableoptions/).

Проверка обновления: [стабильные версии Electron](https://releases.electronjs.org/), [breaking changes](https://www.electronjs.org/docs/latest/breaking-changes), [компиляторы Node 24](https://github.com/nodejs/node/blob/v24.23.0/BUILDING.md).
