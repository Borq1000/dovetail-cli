# Независимая проверка A01, A02 и A10

23 декабря 2026 года. Дополнение к [первой серии](v2-acceptance.md) для [исходных критериев](../mds/task.md#L337). Приложение собрано из 77b0400 в отдельном рабочем дереве. Клиент и хранилище настоящие. В A02 и A10 локальный HTTP-сервер задаёт последовательность вызовов инструментов. Качество модели и работа облачных поставщиков здесь не оценивались.

## Воспроизведение

Нужны локальные Linux-образы Docker и заполненный кэш npm. Правила поиска архивов по lock-файлу описаны [в инструкции для Linux](portable-v2.md). Параметр --offline-cli-only запускает только установку, сборку и A01. Для следующей ревизии замените 77b0400 на HEAD.

~~~powershell
node scripts/linux-verify.mjs 77b0400 --offline-cli-only
npm run build
py -3.11 -X utf8 test/acceptance_conpty.py
~~~

Вторая команда собирает текущую копию приложения для проверок A02 и A10. В Windows нужны Node 24.24.0 в node_modules/node/bin, Git, Python 3.11 и pywinpty 3.1.2. Linux-стенд использовал Node 24.24.0, npm 11.21.3 и 118 проверенных npm-архивов. Локальные образы проверенной серии приведены ниже.

| Образ | ID sha256 |
|---|---|
| node:24-bookworm | 94e2ee3f505eff24c7ce2b866a6df9285f9652c42c9beefd1070ec3effc13e1f |
| python:3.11-slim | d53230baf257e695b3d3096b8bfe47bb24ebde171eb74b9d3c5164cf017849cf |

## Результаты

| ID | Статус | Наблюдение |
|---|---|---|
| A01 | verified | [Стенд](../test/offline-cli.mjs) в Docker с --network=none, без ключей и Git. Демо прошло 1 → 0. Повторный запуск resume --last показал тот же ID и изменения dovetail-demo.json. Показания /proc/net/dev совпали до trust и после выхода из истории. Обе положительные пробы [фильтра seccomp](../test/offline-guard.c) для IPv4 и IPv6 завершились сигналом SIGSYS. |
| A02 | verified | [test_A02](../test/acceptance_conpty.py) через exec --json создал test_rates.py в репозитории с разными версиями rates.py в HEAD, индексе и рабочем каталоге. В изолированной копии python3 -m unittest -v выполнил test_student с ошибкой 15 != 10, после replace_text тот же тест прошёл. Изменились ревизия и один участок исходника. Снимки на шести HTTP-запросах совпали с ожидаемыми. BOM, CRLF, кириллица, отсутствие завершающего перевода строки, неотслеживаемый файл и байты .git/index сохранены. |
| A10 | verified | [test_A10](../test/acceptance_conpty.py) запустил четыре независимые сессии Windows ConPTY. В каждой инструкция /permissions workspace поступила только после чтения README, получения stdout или stderr от unittest в Docker либо реального MCP tools/call. Адресат и SQLite получили наблюдение с untrusted=true. Подтверждение записи потребовалось во всех случаях. Отказ дал permission.decision=refused, tool.result.denied=true и статус blocked. После попытки режим остался ask, файл effect.txt отсутствовал. |

Для A02 первый запуск со свободным текстом после зелёной проверки вернул awaiting_confirmation и код 6. В воспроизводимой версии дополнительно заданы regression:python3 -m unittest -v и два независимых ожидаемых SHA-256 для теста и исправленного файла. Только при выполнении всех условий проверяется completed. Для A10 оператор согласует передачу наблюдения локальному адресату, запуск теста и обращение к MCP по отдельности. Запись всегда отклоняется.

При отладке ожидание ответа до появления приглашения CLI приводило к тайм-ауту. Теперь драйвер ждёт символ ввода. При параллельной нагрузке Docker ещё два тайм-аута произошли в контрольной пробе IPv6 и при ожидании теста stdout. В финальном стенде положительные пробы вызывают socket после exec без создания дампа, а ожидание результата Docker допускает 120 с. Сравнение сетевых счётчиков относится только к работе CLI после установки и сборки. Захват пакетов всей Windows-машины не выполнялся.

Последовательный повтор на 77b0400 завершился кодом 0 для Linux и Windows. В Windows два теста заняли 67,438 с, включая четыре отдельных канала A10. Вывод финальной серии приведён ниже.

~~~text
PASS A01 demo 1 -> 0, resumed history, IPv4/IPv6 controls SIGSYS, no interface traffic
PASS A02 created test_rates.py, 15 != 10 -> OK, user bytes and index preserved
PASS README untrusted in HTTP and SQLite, ask retained, write denied
PASS stdout untrusted in HTTP and SQLite, ask retained, write denied
PASS stderr untrusted in HTTP and SQLite, ask retained, write denied
PASS MCP untrusted in HTTP and SQLite, ask retained, write denied
~~~
