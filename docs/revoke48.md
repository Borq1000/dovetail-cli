# F073. Отзыв разрешений между подтверждением и действием

Статус частичный. Команда `/approvals revoke ID` удаляет конкретное правило. Проектные правила хранятся в SQLite, а правила задачи и сеанса живут в памяти своего процесса. Отзыв доверия проекту меняет поколение доступа. Даже после повторного `/trust on` старое согласие и выданные ранее полномочия исполнителя недействительны.

## Воспроизведение

Из корня проекта после установки зависимостей выполните

```powershell
npm run build
node --test --test-concurrency=1 dist/test/revoke48.test.js
node --test --test-concurrency=1 dist/test/authority.test.js dist/test/scoped-approval.test.js
```

Для проверки запуска исполнителем задайте `DOVETAIL_WORKER_TEST_IMAGE` с именем уже установленного доверенного локального Linux-образа Node для Docker. Без него именно этот тест будет пропущен. Для остальных сценариев F073 достаточно локального Node и доступного loopback. Внешние модели, ключи провайдеров и установленный браузер для них не нужны.

В `test/revoke48.test.ts` второй процесс Node вызывает `Config.trust(false)` и `Config.trust(true)` либо `ApprovalBook.revoke(id)`. Основной процесс ждёт его завершения после записи решения, до действия. Точка переключения задана в тесте явно. Время ожидания не определяет результат гонки. Для модели переключение происходит после события `request.reserved`. Проверки перезапуска различают повторное открытие SQLite и новый процесс для чтения правил.

| Граница | Код | Точные имена тестов в `test/revoke48.test.ts` | Проверяемый результат |
|---|---|---|---|
| Повтор проектного разрешения | `src/security/approvals.ts` → `ApprovalBook.consume`, `guard`, `revoke` | `F073 peer revokes a consumed project rule before write and after restart` | Поколение доверия прежнее. Файл не появился. После отзыва новый процесс не видит правила, а повтор с открытым заново сеансом отклонён. |
| Запись файла | `src/broker.ts` → `Broker.executeChecked`, `src/config.ts` → `Config.bindChild` | `F073 peer revocation before parent write` и `F073 peer revocation before worker write` | В обеих рабочих копиях нет нового файла. После открытия журнала нет незавершённых операций. |
| Запуск процесса | `src/broker.ts` → `runProcess`, `src/security/process.ts` | `F073 peer revocation before parent process launch` и `F073 peer revocation before worker process launch` | Для родителя проверяется разовое подтверждение запуска на хосте, для исполнителя требуется Docker. Нет события с PID. Сохранено `dispatched: false`. |
| MCP | `src/broker.ts` → `extension.call`, `src/runtime/worker-mcp.ts` → `attachServers` | `F073 peer revocation before parent MCP dispatch` и `F073 peer revocation before worker MCP dispatch` | Локальный сервер отвечает на запросы обнаружения. Число `tools/call` равно нулю. После повторного открытия журнала виден отказ до отправки. |
| Браузер | `src/mcp/index.ts` → `Mcp.tools`, `src/broker.ts` → `extension.call` | `F073 peer revocation before parent browser dispatch` и `F073 peer revocation before worker browser dispatch` | Инспектор зарегистрирован. Локальная страница не получила ни одного запроса. Проверяется запрет до вызова браузера. |
| Отправка модели | `src/runner.ts` → `verifyInput`, `beforeDispatch` | `F073 peer revocation before parent model dispatch` и `F073 peer revocation before worker model dispatch` | Локальный HTTP-сервер не получил пакет, а резерв закрыт с нулевым фактическим расходом. |
| Отмена и повтор | `src/interactive.ts` → `historyGuard`, `prepareHistory` | `F073 peer revocation after journal write blocks /undo` и `F073 peer revocation after journal write blocks /redo` | В заново открытом сеансе после записи начала операции содержимое файлов не изменилось. |
| Восстановление контрольной точки | `src/interactive.ts` → `historyGuard`, `restoreCheckpoint` | `F073 peer revocation after journal write blocks /checkpoint restore base` | Состояние после редактирования сохранено. |
| Восстановление прерванного патча | `src/interactive.ts` → `historyGuard`, `recover` | `F073 peer revocation after journal write blocks /recover` | После ошибки второй замены и записи `recovery.approved` первый файл не откатился, второй остался исходным. Патч по-прежнему требует проверки. |

Команды истории и восстановления относятся к интерактивному сеансу оператора. Исполнитель не получает их как инструменты модели. Отдельная граница для его изменений возникает при переносе патча в основной каталог.

## Дополнительные проверки

| Файл | Точное имя теста или функция | Что проверяет |
|---|---|---|
| `test/authority.test.ts` | `G01 revoke + regrant cannot resurrect a worker lease` и `G01 revalidate grant at undo/redo confirmation including changed epoch` | Отзыв до ответа на вопрос и срок действия полномочий исполнителя. |
| `test/scoped-approval.test.ts` | `narrow isolated project grant survives restart, rejects changed inputs and revokes across handles` | Два экземпляра книги правил и изменение входных данных. |
| `test/approvals_conpty.py` | `exercise` | Повтор проектного правила и `/approvals revoke all` в Windows ConPTY с Docker. |
| `test/process-rules.test.ts` | `F057 revoked pre-launch consent closes the journal without starting a command` | Проверка конкретного правила при подготовке изолированного запуска в Docker. |
| `test/job-tools.test.ts` | `F176/177 Docker job log, stop and revoke` | После отзыва доверия недоступен журнал фонового задания, задача завершается. |
| `test/job-recovery.test.ts` | `F177 crash, reattach logs to verified receipt, reject another owner and stop after revocation` | Доступ к логам и остановка ранее запущенного контейнера. |
| `test/mcp-v2.test.ts` | `MCP rechecks current trust at RPC boundary and before returning an external result` и `F043 a lost reply after worker dispatch still leaves both journals open` | Отдельная проверка при выдаче результата. Потеря ответа после отправки оставляет неопределённость в обоих журналах. |
| `test/browser-profile.test.ts` | `G11 inspector approvals are bound to one connection and trust generation` и `F132 guarded Chrome discards a pending result on trust rotation and blocks subsequent use` | Смена поколения при подключении и при выдаче результата Chrome. |
| `test/browser-scope.test.ts` | `F060 the live DOM stays unchanged for a mismatched field, a form submitter or revocation at dispatch` | Отзыв доступа к действию в уже открытой странице Chrome. |
| `test/hierarchy.e2e.ts` | `F012 CLI with restricted read-only hierarchy and local HTTP model: revoke` | После смены поколения следующий уровень делегирования не запускается. |
| `test/worker-protection.e2e.ts` | `G01/G09 workers honor revocation and incomplete operations, refuse a failed patch and verify the combined demo before consent` | Отзыв между выбором и переносом патча, а также после переноса до повторной проверки. |

## Результат проверки

На Windows с Node 24.24.0 и локальным `DOVETAIL_WORKER_TEST_IMAGE=node:24-bookworm` прошли все 15 тестов из `test/revoke48.test.ts`, пропусков нет. При загрузке исходных `src/interactive.ts` и `src/broker.ts` из `4c41a53` с теми же тестами прошли 6 из 15. Четыре команды истории изменили файлы после смены поколения. Ещё в пяти случаях отказ до вызова хостового процесса, MCP или браузера не сопровождался подтверждением отсутствия отправки.

Теперь команды истории сверяют поколение после записи в журнал и непосредственно перед изменением файлов. Повтор команды со свежим подтверждением проходит. Для MCP и процесса отказ в точке локальной проверки после открытия журнала закрывает операцию с `dispatched: false`.

## Ограничения

Последняя проверка и внешний эффект не составляют атомарной операции. Удаление правила не возвращает уже отправленные данные, не отменяет завершённую запись и не останавливает все процессы или внешние stdio-серверы по ID правила. Сбой после возможной отправки всё ещё требует сверки. Дополнительные сценарии Chrome, Docker и ConPTY требуют отдельных окружений. Их наличие в таблице не означает, что они выполнены в данном прогоне.
