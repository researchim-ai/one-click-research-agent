# Windows, Linux и macOS — обязательные целевые платформы

Требование проекта: общий research engine, headless CLI, журнал восстановления и очереди должны работать на Windows, Linux и macOS. Наличие RTX 3090 на текущем стенде не делает CUDA обязательной для продукта. Ускорения инференса выбираются по возможностям конкретного backend и оборудования.

## Закреплённые проверки

`.github/workflows/engine-ci.yml` запускается на push, pull request и вручную:

- Ubuntu 22.04, Windows 2022, macOS 14;
- Node 20.19.1, соответствующий минимальному проверенному runtime нашего Electron, и ветка Node 22;
- полная тестовая батарея, typecheck, production build, сборка и загрузка standalone engine без UI/GPU;
- JUnit-отчёт каждой комбинации сохраняется как CI artifact.

Release workflow также сохраняет сборки для трёх ОС. Изменения workflow подготовлены локально; запуск GitHub Actions не инициирован и успешные результаты Windows/macOS пока не заявляются.

## Исправления 2 декабря 2026 года

- Temp-директория runtime fixtures получается через `os.tmpdir()` вместо жёсткого `/tmp`.
- Workspace identity учитывает физический путь: macOS aliases через `/private`, symlinks и Windows junctions ведут к одному журналу и source scope.
- Буква Windows drive нормализуется, namespace aliases `\\?\`/UNC приводятся к общей форме. Регистр директорий сохраняется: Windows может содержать case-sensitive каталоги, Linux тоже различает регистр.
- Windows sharing violations при замене checkpoint повторяются ограниченно: максимум четыре попытки, задержки 10/20/40 ms. Старый файл перед rename не удаляется; copy/unlink fallback не используется. При окончательной ошибке старый checkpoint сохраняется.
- Directory fsync остаётся best effort на платформах, где он недоступен. Это не обещание одинаковых гарантий потери питания на любой FS.
- Fault tests учитывают платформенную форму exit status после принудительного завершения. Проверка содержимого файла, состояния журнала и отсутствия повторного эффекта сохраняется на всех ОС.
- Windows security tests используют directory junction там, где создание file symlink потребовало бы дополнительных привилегий.

Для различий сигналов и проверки существования PID использована первичная [документация Node 20](https://nodejs.org/docs/latest-v20.x/api/process.html#signal-events). Контракт замены существующего пути через rename описан в [документации fs](https://nodejs.org/docs/latest-v20.x/api/fs.html#fsrenameoldpath-newpath-callback).

## Границы проверки

Локальная среда — Linux. Проверки Windows path semantics и sharing errors выполняются здесь как branch/fault tests; они не заменяют реальный Windows runner. Junction/symlink tests создают реальные ссылки средствами текущей ОС. Проверка физического workspace path и вложенных source scopes выполняется на текущей FS.

Локально: **326 passed, 3 skipped**, финальный `test:engine`: **101 passed**. TypeScript, production build и загрузка standalone exports прошли. Итоговые Linux результаты записаны в `cross-platform-engine-2026-12-02.json`. Проверки на Windows/macOS, архитектуры CPU и упаковку следует оценивать по фактическим CI artifact; одинаковые возможности CUDA/Metal/CPU или DFlash на разных платформах этим пакетом не устанавливаются.
