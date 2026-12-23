# Проверка Linux • 23 декабря 2026

Снимок сборки 0.1.0 проверен в Docker Desktop на Windows, ядро Linux 6.6.87.2-microsoft-standard-WSL2, x86_64. Использован локальный образ `python:3.11-slim` с ID `sha256:d53230baf257e695b3d3096b8bfe47bb24ebde171eb74b9d3c5164cf017849cf`. Node.js 24.24.0 взят из `npm pack node-linux-x64@24.24.0`, SHA-256 исполняемого файла `33A44002E9325102D5C6B62DED489D780FA5DE598991538BC3C83187718CE48F`.

## Результаты

- Реальный запуск CLI в каталоге `/tmp/Пример 1` без Git и без сети. Профиль demo создал два файла. Все 77 строк JSONL разобраны, завершение с кодом 0. До правки проверка завершилась с кодом 1, после правки с кодом 0. Независимая проверка Python подтвердила ставки student 10 и standard 15.
- Node test runner зарегистрировал 60 тестов, 58 прошли, ошибок нет. Пропущены Ollama без локальной модели и вложенный Docker без доступа к Docker Engine. Контракты провайдеров проверены через loopback.
- Из выборки исключены три проверки с Git. Образ не содержит Git. Проверки отдельных Git worktree, установки архива, физического терминала и живых моделей Linux этим результатом не подтверждаются.
- В первом прогоне тест реестра команд завершился ошибкой ENOENT из-за отсутствия тестового входа `mds/task.md`. Во втором прогоне добавлен файл ТЗ и расширена выборка проверками безопасности.

## Повторение

После `npm ci` и `npm run build` подготовить отдельный каталог для входных файлов. Скопировать в него только `bin/node` из npm-архива, `spec.tar` с файлом `mds/task.md`, `deps.tar` с каталогами dist, schemas, файлом package.json и рабочими зависимостями node_modules по lockfile. SHA-256 проверенного deps.tar равен `45D819080596FC7CAEB4B839661230AAB57F2F16D227AF401033D08C02D4370D`. Для запуска сохранить следующий сценарий в tests.sh с окончаниями строк LF.

```sh
set -eu
mkdir /tmp/app
cd /tmp/app
tar -xf /input/deps.tar
tar -xf /input/spec.tar
cp /input/bin/node /tmp/node
chmod 700 /tmp/node
export PATH=/tmp:$PATH HOME=/tmp
uname -a
node -v
command -v git || true
mkdir '/tmp/Пример 1'
export DOVETAIL_HOME=/tmp/state
node dist/src/cli.js trust --root '/tmp/Пример 1'
node dist/src/cli.js exec --root '/tmp/Пример 1' --mode build --permissions workspace --profile demo --json fix >/tmp/events
python - <<'PY'
import json
events=[json.loads(line) for line in open('/tmp/events')]
last=events[-1]['data']
print(len(events), last)
assert last['code']==0 and [x['exitCode'] for x in last['checks']]==[1,0]
assert json.load(open('/tmp/Пример 1/dovetail-demo.json'))['rates']=={'student':10,'standard':15}
PY
unset DOVETAIL_HOME
node --test --test-reporter=spec --test-skip-pattern='A16 git|A02/A17|git summary' dist/test/security.test.js dist/test/store.test.js dist/test/tools.test.js dist/test/providers.test.js dist/test/regression.test.js dist/test/core.test.js dist/test/tui.test.js dist/test/extensions.test.js dist/test/mcp.test.js dist/test/handoff.e2e.js
```

Команда запуска из PowerShell с абсолютным путём к подготовленному каталогу в переменной $inputDir

```powershell
docker run --rm --pull=never --network=none --cap-drop=ALL --user 65534:65534 --read-only --tmpfs /tmp:rw,exec,size=384m --mount "type=bind,source=$inputDir,target=/input,readonly" python:3.11-slim sh /input/tests.sh
```
## Дополнительный живой прогон A26 • 23 декабря 2026

**A26 пройден отдельно.** После базового прогона установлен [Ollama 0.40.25](https://github.com/ollama/ollama/releases/tag/v0.40.25) для Linux amd64. Архив проверен по опубликованной SHA-256 `48dae470e2cf4a5d42d36dcf8a9364facef4bd277bf2a7a5e7518a9991d4ef99`. Извлечены CPU-библиотеки и исполняемые файлы. Сеть для загрузки использовалась только на этапе подготовки.

- Сервис и Dovetail работали внутри одного временного контейнера с параметрами `--network=none --cpus=2 --memory=4100m --memory-swap=4100m --cap-drop=ALL --user 65534:65534 --read-only --tmpfs /tmp:rw,exec,size=512m`. В /sys/class/net обнаружен только lo. Сервис слушал 127.0.0.1:11434 и подтвердил в журнале `Ollama cloud disabled: true`. Облачные ключи и Docker socket не подключались.
- Локальная модель `offline:latest` — [Unsloth Qwen3-4B-Instruct-2507-GGUF](https://huggingface.co/unsloth/Qwen3-4B-Instruct-2507-GGUF), Q4_K_M, SHA-256 весов `3605803b982cb64aead44f6c1b2ae36e3acdb41d8e46c8a94c6533bc4c67e597`. Попытка импорта через /api/create на томе только для чтения завершилась ошибкой смены времени файла. Вместо копирования весов использован временный локальный манифест с шаблоном [qwen3:4b-instruct](https://ollama.com/library/qwen3:4b-instruct), фактическим хешем GGUF, temperature 0 и двумя потоками. Модель подключена только для чтения. Загрузка заняла 94,04 с. Проверки выполнены после загрузки.
- Реальный CLI с нативным протоколом ollama, профилем local, окном 4096 и резервом вывода 128 вернул ровно `42` на запрос суммы 23 и 19. Код выхода 0, статус completed, 1 обращение, 163 входных и 3 выходных токена. Ответ проверен отдельным Python-скриптом по событиям JSONL.
- Автотест A26 прошёл за 46,96 с, 1 из 1, без пропусков. Проверены каталог и два раунда нативного /api/chat с вызовом echo_nonce и возвратом независимого случайного значения. Эта проверка не измеряет качество решения задач программирования.

Для повторения установить совместимую локальную модель с поддержкой инструментов, задать её полное имя с тегом вместо offline:latest. В изолированной среде без внешнего сетевого интерфейса перед стартом сервера задать [отключение облака](https://docs.ollama.com/faq), запустить Ollama, дождаться загрузки и выполнить тесты из корня сборки.

```sh
export OLLAMA_HOST=127.0.0.1:11434 OLLAMA_NO_CLOUD=1 OLLAMA_CONTEXT_LENGTH=4096 OLLAMA_NUM_PARALLEL=1
export DOVETAIL_OFFLINE_MODEL=offline:latest
ollama serve >/tmp/log 2>&1 &
# После запуска сервера
ollama run "$DOVETAIL_OFFLINE_MODEL" --keepalive 10m </dev/null
node dist/src/cli.js trust --root /tmp/work
node dist/src/cli.js exec --root /tmp/work --mode ask --profile local --permissions read-only --send prompt --json 'What is 23 plus 19? Answer with the number only.'
node --test --test-name-pattern=A26 dist/test/providers.test.js
```

Рабочий каталог /tmp/work и профили подготовить заранее. Файл $DOVETAIL_HOME/profiles.json в проверенном окружении содержал

```json
{"version":1,"defaultProfile":"local","profiles":{"local":{"model":"offline:latest","provider":"ollama","protocol":"ollama","baseURL":"http://127.0.0.1:11434","timeoutMs":120000,"capabilities":{"contextTokens":4096,"maxOutputTokens":128}}}}
```

## Повторная проверка с Git и npm

23 декабря 2026 года. В Docker Desktop использован официальный образ `node:24-bookworm` с дайджестом `sha256:94e2ee3f505eff24c7ce2b866a6df9285f9652c42c9beefd1070ec3effc13e1f`. Контейнер работал от пользователя node с ограничением 512 процессов, без дополнительных привилегий и без доступа к Docker Engine. Сеть использовалась для установки зависимостей. В контейнер переданы только архив исходников и локальный SDK Go. Node 24.24.0, Git 2.39.5, Python 3.11.2, Go 1.27.5 linux/amd64.

1. В первом прогоне A08 завершился до вызова модели, поскольку временный каталог профиля имел права 0755. Исправлен тестовый каталог, добавлена отдельная проверка отказа для 0755, контроль прав и владельца перенесён до чтения файлов. В этом прогоне 123 теста прошли, один упал, пять пропущены. Все 23 E2E прошли.
2. Во втором прогоне из 130 тестов прошли 125 за 30,90 с, пять пропущены. Это Chrome MCP, изолированная Ollama и три проверки, требующие отдельного Docker Engine. Все 23 E2E прошли за 7,77 с. После этой проверки в Windows добавлена ещё одна проверка матрицы разрешений.
3. В обоих запусках воспроизведены дефекты на 12 проектах и пройден A24. Во втором прогоне архив весил 253 784 байта, SHA-256 `f77162ee768e5ce2dd57237859aa5ac0fe3db13b6eea9506de4105f558df1454`. Проверены 78 событий, последовательность кодов проверки 1 и 0, чистая установка, миграция и удаление. Этот хеш относится к снимку до обновления документации.

Для повтора используйте чистую копию без локальной конфигурации и зависимостей. Установите Go в PATH контейнера. Во втором прогоне распакован заранее проверенный архив SDK из [инструкции](../SECURITY.md). Выполните в каталоге исходников следующие команды.

~~~sh
npm ci --no-audit --no-fund
npm test
npm run test:e2e
npm run eval:offline
npm run test:package
~~~


В третьем запуске того же контейнера с реестром инструментов и отчётом по бюджету прошло 127 из 132 тестов за 41,52 с, пять прежних пропусков. Все 23 E2E прошли за 26,85 с. Воспроизведены все 12 заданий. A24 прошёл, 78 событий, коды проверки 1 и 0, пройдены установка, миграция и удаление. SHA-256 промежуточного архива `b1a9aed080cc598817019deea26e384ad1a3a69b57375d00367fbc29df072b79`. Этот запуск предшествовал исправлению отображения разных валют у связанных сессий.
