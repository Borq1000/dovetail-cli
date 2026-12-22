# MCP

Регистрация выполняется только в пользовательском файле `$env:DOVETAIL_HOME/mcp.json`. Для stdio задайте абсолютные пути к установленному исполняемому файлу и модулю. Не помещайте секреты в аргументы, URL и имена инструментов.

```json
{
  "version": 1,
  "servers": {
    "local": {
      "command": "C:\\Program Files\\nodejs\\node.exe",
      "args": ["C:\\tools\\server.mjs"],
      "env": ["LOCAL_TOOL_KEY"]
    },
    "docs": {
      "url": "https://example.org/mcp",
      "bearerEnv": "DOCS_TOKEN"
    }
  }
}
```

Команда `/mcp list` показывает настройки и подключения. После `/mcp connect local` прочитайте запрос запуска и перечень возможностей. Stdio запускается от вашего имени с рабочей папкой Dovetail, базовым окружением SDK и перечисленными переменными, без изоляции файлов или сети. Устанавливайте только проверенные серверы. Для Streamable HTTP необходим HTTPS или loopback, переходы по редиректам запрещены.

Команда `/mcp tools` показывает описания и схемы. Содержимое недоверенное, модель видит схемы в режиме сборки. Имена имеют вид `mcp_local__echo`. Перед вызовом клиент заново загружает каталог и отменяет операцию при изменениях. Для согласования используйте `/mcp reconnect local`, для отключения `/mcp disconnect local`. Тайм-аут одного RPC составляет 15 секунд. Ctrl+C отменяет ожидание, внешний сервер мог уже выполнить действие. Проверьте его состояние до повтора.

Поддерживаются текстовые результаты, до 64 инструментов на сервер, входные схемы из простых объектов и массивов, строк, чисел, enum и ограничений размера. Регулярные выражения, ссылки и рекурсивные объединения не разрешены. Схемы с другими конструкциями отклоняются. Не полагайтесь на фильтрацию для доступа к секретам через недоверенный сервер.

## Chrome DevTools

Используйте только отдельный тестовый профиль. Тест `test/chrome.test.ts` задаёт headless и isolated, отключает статистику и CrUX по [инструкции Chrome DevTools MCP](https://github.com/ChromeDevTools/chrome-devtools-mcp). Он проверяет список страниц нового браузера без подключения к личной сессии.

```powershell
$dir = Join-Path $env:TEMP ([guid]::NewGuid().ToString())
npm install --prefix $dir --ignore-scripts chrome-devtools-mcp@1.17.0
$env:DOVETAIL_CHROME_MCP = Join-Path $dir 'node_modules/chrome-devtools-mcp/out/Default/gen/src/bin/chrome-devtools-mcp.js'
npm run build
node --test dist/test/chrome.test.js
```
