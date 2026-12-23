# F055. Оболочки в изолированном запуске

Вызовите `/sandbox` и проверьте `available`. При успешной проверке поле `imageShells` показывает, какие имена разрешаются через `command -v` в стандартном `PATH` доверенного Linux-образа. Проверка выполняется внутри того же временного контейнера, который проверяет ограничения записи и сети. Она не запускает перечисленные интерпретаторы и не читает каталог проекта.

- `bash` и `bash.exe`, `pwsh` и `pwsh.exe`, `powershell` и `powershell.exe`, `cmd` и `cmd.exe` проверяются по отдельности. Для каждого имени выводится `true` или `false`.
- `true` сообщает о наличии имени. Оно может вести к обёртке. Версию, работоспособность программы и право на её запуск проверяйте отдельно. Подключение пользовательского SDK может менять `PATH` при запуске.
- При `available: false` поле отсутствует. Запуск с [правилами команд](process-rules.md) и любой запуск от делегированного исполнителя требуют проверенной изоляции.
- В Linux-образе с PowerShell Core укажите точное имя `pwsh` в `processRules`. Разрешение на `powershell.exe` к нему не применяется. Если в образе нет нужной программы, Dovetail не пытается запустить одноимённый файл в Windows.

Пример правила с обязательным разовым согласием для обеих ролей. В каталоге проекта `shell fixture` должен существовать проверенный пользователем сценарий `probe.ps1`.

```json
{
  "processRules": [
    {
      "tool": "run_process",
      "executable": "pwsh",
      "argv": ["-NoProfile", "-NonInteractive", "-File", "probe.ps1", "two words", "literal;$HOME"],
      "cwd": "shell fixture",
      "env": { "CI": "fixture value" },
      "timeout": 30000,
      "maxOutput": 4096,
      "decision": "ask"
    }
  ]
}
```

## Воспроизведение

[Проверки F055](../test/shell50.test.ts) используют обычный брокер, локальные файлы и отдельную рабочую копию исполнителя. В PowerShell соберите проект и укажите уже доступный доверенный Linux-образ с Bash и Node без обёрток для программ Windows.

```powershell
npm.cmd run build
$env:DOVETAIL_WORKER_TEST_IMAGE = "node:24-bookworm"
.\node_modules\node\bin\node.exe --test dist/test/shell50.test.js
```

Если есть отдельный доверенный локальный Linux-образ с `pwsh`, `/bin/sh` и Python 3 или Node, укажите его в `DOVETAIL_PWSH_TEST_IMAGE` перед запуском. Пока переменная образа не задана, соответствующая серия пропускается. Если указанный образ недоступен, серия завершается ошибкой. Без Docker в обеих ролях проверяются точное совпадение команды, приоритет отказа, отзыв правил и запрет запуска на хосте.

Для Bash и PowerShell Core сценарии сверяют признаки интерпретатора, рабочий каталог, значение `CI` и два буквальных аргумента. Сценарий проверяет отсутствие `.env` и записывает временный файл, который должен остаться внутри контейнера. Изменение сценария во время повторного согласования прерывает запуск. В отдельной серии с образом без `powershell.exe` и `cmd.exe` ожидается код 127 от каждого вызова и идентификатор контейнера в журнале.

Встроенная изоляция поддерживает Linux. Успешный запуск Windows PowerShell и CMD в изолированной среде Windows остаётся непроверенным.

## Воспроизведение с PowerShell Core

Стенд Linux amd64 использует имеющийся локально Node 24 Bookworm и [пакет Microsoft для Debian 12](https://packages.microsoft.com/debian/12/prod/pool/main/p/powershell/). При первой подготовке нужен доступ к репозиторию Microsoft. SHA-256 пакета версии 7.6.9 сверяется с [индексом Microsoft](https://packages.microsoft.com/debian/12/prod/dists/bookworm/main/binary-amd64/Packages) и закреплён в [рецепте образа](../scripts/pwsh56.Dockerfile). Содержимое устанавливается только в образ. [Обзор PowerShell в Docker](https://learn.microsoft.com/en-us/powershell/scripting/install/powershell-in-docker).

~~~powershell
$dir = New-Item -ItemType Directory -Path (Join-Path ([IO.Path]::GetTempPath()) ([guid]::NewGuid().ToString()))
Invoke-WebRequest -UseBasicParsing -Uri https://packages.microsoft.com/debian/12/prod/pool/main/p/powershell/powershell_7.6.9-1.deb_amd64.deb -OutFile (Join-Path $dir.FullName powershell.deb)
docker build --network none --pull=false -t dovetail-pwsh:7.6.9-node24 -f scripts/pwsh56.Dockerfile $dir.FullName
if ($LASTEXITCODE) { throw 'Docker build failed' }
$env:DOVETAIL_WORKER_TEST_IMAGE = "node:24-bookworm"
$env:DOVETAIL_PWSH_TEST_IMAGE = "dovetail-pwsh:7.6.9-node24"
npm.cmd run build
node --test dist/test/shell50.test.js
~~~

На исходном запуске без подключаемого SDK оба экземпляра `pwsh` завершались с кодом 139 при инициализации конфигурации в `/nonexistent`. Теперь `HOME=/tmp` задаётся в отдельном tmpfs каждого контейнера, в том числе при отсутствии SDK. Проверены пустой начальный каталог по контрольному имени, локальная запись внутри контейнера, буквальные аргументы, ограничение окружения и отказ при изменении сценария перед исполнением. Эта проверка не покрывает нативные `powershell.exe` и `cmd.exe` в Windows-контейнере.
