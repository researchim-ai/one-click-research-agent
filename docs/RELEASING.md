# Публикация версии 0.1.9

Источник версии — `package.json`; корневые версии `package-lock.json` должны совпадать. Electron-builder берёт версию из пакета, имена артефактов содержат `${version}`. История изменений — `CHANGELOG.md`. Проверка: `npm run release:check`.

0.1.9 исправляет падения CI версии 0.1.8. Уже отправленный тег `v0.1.8` не переписывается. Linux/macOS получают явные цели в package scripts: одного `--arm64` недостаточно, когда YAML содержит собственные `target.arch`. План архитектур проверяется тестами через установленный electron-builder.

В Windows пять тестов падали до запуска fixture из-за `--import C:\…`: теперь передаётся `pathToFileURL(...).href`. В Linux ARM успешная сборка ARM64 переходила к лишней сборке x64 и падала на `g++ -m64`; явные CLI targets исключают добавление архитектур из YAML. Источник диагностики — [run v0.1.8](https://github.com/researchim-ai/one-click-research-agent/actions/runs/47328100375).

Агент не выполняет `git push`. Коммит, тег и отправку выполняет пользователь.

Из корня репозитория, после просмотра `git diff`:

```bash
npm run release:check
git status --short
git add -A
git commit -m "Release v0.1.9"
git tag -a v0.1.9 -m "Release v0.1.9"
git push --atomic origin main v0.1.9
```

Команды рассчитаны на текущую ветку `main`. Не заменяйте существующий тег принудительно: если версия уже опубликована, выпустите следующую. Если коммит уже создан, не создавайте пустой коммит повторно.

Push ветки запускает Engine compatibility. Push тега `v0.1.9` запускает Release desktop apps:

- Linux x64 и ARM64: AppImage, deb, tar.gz, каждая архитектура на своём Linux-раннере.
- Windows: отдельные NSIS setup x64/ARM64 и portable x64; ARM64 собирается кросс-компиляцией на Windows x64, тесты выполняются на x64.
- macOS Intel и Apple Silicon: dmg и zip, каждая архитектура на своём macOS-раннере.

Сначала проверяются версия, lock-файл, changelog и тег. В каждом задании упаковки запускаются тесты. После успеха всех сборок общий job публикует GitHub Release и прикладывает файлы. При ошибке сборки релиз не публикуется. Необходимы доступные GitHub-hosted runners и разрешённые Actions в репозитории.

Ручной workflow_dispatch собирает Actions artifacts, но не публикует Release без запуска на теге. Только push ветки без тега не запускает release workflow.

Сборки не подписаны сертификатом Windows или Apple Developer и не нотарифицированы. Настройка подписи требует отдельных сертификатов/secrets.

Статус: https://github.com/researchim-ai/one-click-research-agent/actions

Результат: https://github.com/researchim-ai/one-click-research-agent/releases/tag/v0.1.9

Источники конфигурации: [GitHub runner labels](https://docs.github.com/en/actions/reference/runners/github-hosted-runners), [electron-builder NSIS](https://www.electron.build/docs/nsis/), [portable options](https://www.electron.build/docs/api/electron-builder.interface.portableoptions/).
