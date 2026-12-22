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
