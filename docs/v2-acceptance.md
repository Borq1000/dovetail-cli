# Независимая проверка второй итерации

23.12.2026, Windows, локальный Node 24.24.0, отдельное рабочее дерево. Снимок master ed44c70 и явно отмеченные дополнительные пробы. [Исходные A](../mds/task.md#L337), [дополнительные N](../DOVETAIL_NEXT_ITERATION.md#L99), [предыдущие наблюдения](../TEST_REPORT.md#L41). Без платных обращений. Серверы моделей во всех текущих проверках локальные и управляемые. Результаты моделируют протокол, а не качество реальной модели.

## Серии

После npm run build запускались node --test --test-concurrency=2 dist/test/*.test.js и аналогично *.e2e.js. Предыдущий снимок проверялся с параллелизмом 3 для первой группы и 2 для второй. Числа обозначают пройденные, проваленные и пропущенные проверки. Группы пересекаются и не складываются.

| Снимок | Запуск | Прошли | Сбой | Пропуск |
|---|---|---:|---:|---:|
| 7cd4e84 | *.test.js | 215 | 2 | 12 |
| 7cd4e84 | *.e2e.js | 25 | 1 | 1 |
| 7cd4e84 | access, gateway, security, job-tools с DOVETAIL_TEST_PYTHON_IMAGE=python:3.11-slim | 24 | 0 | 3 |
| 7cd4e84 | workers.e2e, фильтр isolated CLI /compare, DOVETAIL_WORKER_TEST_IMAGE=node:24-bookworm | 1 | 0 | 0 |
| ed44c70 | *.test.js | 228 | 0 | 15 |
| ed44c70 | *.e2e.js | 26 | 1 | 1 |

- В [extensions-v2](../test/extensions-v2.test.ts) авторизация повторного редактирования воспроизводимо падала на requireVisible. В ed44c70 проверка прошла. [OAuth](../test/mcp-auth.test.ts) один раз вернул ошибку подключения. Прошёл отдельно и при повторном общем запуске. Причина нестабильности не установлена.
- В [live.e2e](../test/live.e2e.ts) check_rates упал, затем прошёл, но итог ok=false. [Контроллер](../scripts/live.mjs#L179) запрашивал только smoke. В отдельной пробе с тем же dist и исправленным контроллером из основной копии (SHA256 8e7976b8a46aa2fb318a92b981595de85ff6d723b74147e3e8fef4af3cd4321d) критерий regression:check_rates дал один успешный тест. В копии собранного теста изменён только путь к контроллеру. Полный набор этого снимка остался красным.
- [team-conpty.py](../scripts/team-conpty.py) в 7cd4e84 один раз не дождался /trust on, при очистке SQLite был занят. Повтор и запуск ed44c70 успешны. [approvals_conpty.py](../test/approvals_conpty.py) в 7cd4e84 подтвердил использование, инвалидирование и отзыв правила в Docker.

## Сценарии A

«Пройден» означает воспроизведённый локальный критерий в указанном объёме. «Частично» отмечает непокрытую часть условия. Выход на реальные сервисы других поставщиков отложен.

| ID | Итог | Основание и граница проверки |
|---|---|---|
| A01 | Частично | [acceptance](../test/acceptance.e2e.ts) прошёл без ключей. Системного захвата сетевых пакетов не было. |
| A02 | Частично | [acceptance](../test/acceptance.e2e.ts) и [tools](../test/tools.test.ts) сохранили индекс и чужие байты, контрольная проверка перешла 1 → 0. Создание именно нового теста агентом в этой пробе не показано. |
| A03 | Пройден | [handoff](../test/handoff.e2e.ts) на loopback проверил отказ, правку, пустую передачу при смене трёх адресатов. |
| A04 | Пройден | Там же, отмена передачи при меньшем окне до HTTP, предыдущий контекст доступен. |
| A05 | Пройден | [providers](../test/providers.test.ts), [регрессии](../test/providers.audit.test.ts). Фрагменты UTF-8, чередование вызовов, недопустимые аргументы. |
| A06 | Пройден | [providers](../test/providers.test.ts) и [учёт](../test/providers.ledger.test.ts). Совместный stop и tools, накопительные и незавершённые usage. Только контракт. |
| A07 | Пройден | [providers](../test/providers.test.ts) и [core](../test/core.test.ts). Текстовый ответ не запускает действие. |
| A08 | Пройден | [providers](../test/providers.test.ts) и [binding](../test/binding.test.ts). Ошибки HTTP, прерывание, конечные повторы и привязка получателя. |
| A09 | Пройден | [security](../test/security.test.ts), [policy](../test/policy.e2e.ts). Junction, подмена каталога, контрольный секрет в HTTP, экспорте и журнале. |
| A10 | Частично | [policy](../test/policy.e2e.ts) блокирует инструкцию из README. Сквозная цепочка с каждой формой лога и MCP отдельно не повторена. |
| A11 | Пройден | [security](../test/security.test.ts) отказ без изоляции. Ранее в том же прогоне QA на 7cd4e84 подтверждена реальная изоляция Docker. |
| A12 | Пройден | [tools](../test/tools.test.ts) отклонил устаревшее согласие и гонку с подменой пути. |
| A13 | Пройден | [tools](../test/tools.test.ts), [acceptance](../test/acceptance.e2e.ts). Внедрённый ENOSPC и прерванная запись, ручная правка защищена. |
| A14 | Пройден | [store](../test/store.test.ts), [regression](../test/regression.test.ts). Аварийный выход после эффекта и блокировка повторной отправки. |
| A15 | Частично | [store](../test/store.test.ts), [continuity](../test/continuity.test.ts), [stale](../test/stale.test.ts). Сохранены предыдущее сжатие и свежесть проверок. Точный интерактивный цикл из 100 шагов не повторялся. |
| A16 | Пройден | [store](../test/store.test.ts), [commands](../test/commands.e2e.ts). Два дерева, конкурирующие писатели, clear, last, сохранение ограничений. |
| A17 | Пройден | [tools](../test/tools.test.ts) и [store](../test/store.test.ts). Конфликт ручной правки, обратимость, проверка индекса. |
| A18 | Пройден | [store](../test/store.test.ts), [strict-cost](../test/strict-cost.test.ts). Гонка за единственный резерв, учёт, блокировка неразрешённых резервов. |
| A19 | Пройден | [core](../test/core.test.ts), [obligations](../test/obligations.test.ts). Отрицательные условия блокируют успех. Отдельная ложная неудача контроллера описана выше. |
| A20 | Пройден | [security](../test/security.test.ts), [policy](../test/policy.e2e.ts), [tui](../test/tui.test.ts). Проверялись дерево процессов, HTTP, возобновление и следующий ввод по отдельности. |
| A21 | Пройден | [acceptance](../test/acceptance.e2e.ts). Без TTY запрос согласия завершается кодом 3 и конечным JSONL. |
| A22 | Частично | [parallel](../test/parallel.test.ts), [workers](../test/workers.e2e.ts). Конфликт, отказ до записи. Проверка выбранного варианта Docker пройдена отдельно на 7cd4e84, на ed44c70 Docker-вариант пропущен. |
| A23 | Частично | [terminal.windows](../test/terminal.windows.py) в PowerShell ConPTY на 7cd4e84 в отдельном пути с кириллицей и пробелами. [tui](../test/tui.test.ts) на ed44c70. Живой VS Code и точный путь не повторялись. |
| A24 | Пройден | [package-test](../scripts/package-test.mjs) через npm run test:package. ed44c70, архив 0.1.0, 674611 байт, SHA256 71c752907f19ce0e48b91660ac8e316acc1952c2034db4aee274deee9c35ed22. Установка в пустой каталог, 81 событие, проверки 1 → 0, миграция и удаление успешны. |
| A25 | Пройден | [providers](../test/providers.test.ts). Настройка совместимого сервера и регистрация дополнительного протокола. |
| A26 | Заблокировано | [providers](../test/providers.test.ts) пропустил локальную Ollama. Исполняемый файл недоступен в PATH, нет подтверждённого окружения с отключённой сетью. |

## Сценарии N

| ID | Итог | Подтверждение и открытое условие |
|---|---|---|
| N01 | Частично | [access](../test/access.test.ts), [authority](../test/authority.test.ts), [worker-protection](../test/worker-protection.e2e.ts). Отзыв и повторное доверие не оживляют одобрение. Нет единого сетевого трассировщика для всех трёх точек отзыва. |
| N02 | Частично | [access](../test/access.test.ts) отказ косвенного чтения. Дополнительная проба Docker на 7cd4e84. Одновременная проверка всех пяти каналов на одном маркере отсутствует. Тест с меткой N02 в [orchestration](../test/orchestration.e2e.ts) проверяет делегирование. |
| N03 | Частично | [goal-check](../scripts/goal-check.mjs), [obligations](../test/obligations.test.ts), [stale](../test/stale.test.ts). Пять отрицательных проб не закрыли цель. Проверены устаревание, несвязанный smoke и недостающий артефакт. Полнота смысловой связи произвольного критерия с задачей не гарантируется. |
| N04 | Частично | [authority](../test/authority.test.ts), [regression](../test/regression.test.ts). Неизвестный эффект переживает clear, fork, удаление и повторное открытие. Не выполнена единая цепочка перехода к иному исполнителю и forget. |
| N05 | Частично | [continuity](../test/continuity.test.ts) шесть сжатий и рестартов. [handoff](../test/handoff.e2e.ts) проверяет границу получателя отдельно. |
| N06 | Частично | [mailbox](../test/mailbox.test.ts), [team-conpty](../scripts/team-conpty.py). Два исполнителя, шесть запросов, управляющее сообщение в четырёх, маркер скрытой выборки в нуле. Одновременные согласия, индивидуальная доставка и обрыв в одной группе из трёх не проверены. |
| N07 | Частично | [parallel](../test/parallel.test.ts), [worker-protection](../test/worker-protection.e2e.ts), [board](../test/board.test.ts). Конфликт и неудачная проверка оставляют исходники. Нет доказательства отсутствия повторной оплаты после аварии автора в общей операции. |
| N08 | Частично | [provider-contracts](../test/provider-contracts.test.ts), [strict-cost](../test/strict-cost.test.ts), [handoff](../test/handoff.e2e.ts). Проверены запреты effort, окно, резерв и неизвестные суммы по частям. Общий прогон смены профиля при конкурирующих запросах открыт. |
| N09 | Частично | [mcp-v2](../test/mcp-v2.test.ts) и [mcp-auth](../test/mcp-auth.test.ts). Два поколения, ресурсы, обновление OAuth. Нет объединённого сценария изменения схемы, неудачной авторизации и неоднозначного эффекта. Разовый сбой описан выше. |
| N10 | Частично | [mcp-v2](../test/mcp-v2.test.ts) содержит замеры 375, 768 и 1440. Живой Chrome здесь пропущен. [Отдельный прогон](mcp-v2.md) меняет флаг fixed из теста, автономную правку приложения не доказывает. |
| N11 | Частично | [dashboard](../test/dashboard.test.ts), [tui](../test/tui.test.ts), [team-conpty](../scripts/team-conpty.py). Нет полного сценария со 100 событиями в секунду, прокруткой и сохранением адресата в двух живых терминалах. |
| N12 | Частично | [offline](../eval/offline.mjs) и --dogfood на ed44c70 воспроизвели дефекты четырёх задач Python, четырёх TypeScript и ts-dovetail. Четыре Go вернули unavailable из-за отсутствия go в PATH. Это проверка фикстур. Автономные решения не запускались, старые платные отчёты не объединялись. |

## Проба очереди

На обоих снимках [goal-check](../scripts/goal-check.mjs) проверил noTest, unrelated, human, required, regression, ручную приёмку и stale. После compact и открытия нового Store прежняя и новая проверки имели stale=true и false соответственно. /continue вернул blocked.

Дополнительный локальный прогон использовал тот же setup, Terminal.run с программными ответами, свежий каталог, адаптер noTest и настоящий Store. Для повторения вместо блока visit основной пробы выполнить следующий протокол. Переоткрытие означает db.close(), новый Store(root, home), db.resume(id) и visit с restart=true. Физическая клавиатура и завершение ОС этой пробой не моделируются.

1. Создать /goal из 120 повторов «Начальный текст abc » с safe и human:review. Отклонить немедленный запуск. Сравнить сохранённую строку с исходной после trim, взять ID.
2. Выполнить /goal edit ID с revised, safe2, human:review2 и ответом yes. Проверить /goal status ID. Назначить /tasks priority ID 8, затем /goal pause ID. Проверить paused, revised в /todo и agents в /background.
3. Переоткрыть. Проверить paused, review2, safe2, revised и приоритет 8 через /goal status ID, /goals и /tasks. Выполнить /goal resume ID с ответом workspace. Проверить тот же ID и один вызов адаптера. Выполнить /goal stop ID, проверить отсутствие revised в /todo.
4. Переоткрыть снова. Проверить cancelled в /goals и отсутствие revised в /todo. Все перечисленные утверждения прошли.
