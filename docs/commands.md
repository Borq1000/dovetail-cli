# Dovetail Code

Команда | Действие | Action | Возможен запрос
---|---|---|---
`/notify [on\|errors\|off]` | Уведомления о задачах | Task notifications | —
`/paste-image question` | Изображение Windows с отдельным согласием | Windows clipboard image with explicit consent | →
`/help [command]` | Справка по командам | Show command help | —
`/status` | Текущий сеанс и права | Show session and permissions | —
`/doctor [--probe]` | Диагностика, проба может быть платной | Diagnose setup, probe may cost money | →
`/exit` | Сохранить сессию и выйти | Save and exit | —
`/setup [provider]` | Настроить модель | Set up a provider and enter a key privately | —
`/connect [provider] [--options]` | Подключить профиль | Configure a profile | —
`/providers` | Поставщики и профили | List providers and profiles | —
`/models [provider\|favorites\|use profile\|select profile new-profile model-id\|refresh [profile]]` | Каталог и выбор модели | List and select models | →
`/model [profile]` | Выбор профиля и перенос данных | Switch profile and review handoff | —
`/effort [level\|--clear]` | Глубина рассуждения | Set reasoning effort | —
`/profile [favorite on\|off]` | Параметры модели | Show model settings | —
`/permissions [read-only\|ask\|accept-edits\|auto\|workspace\|custom]` | Изменить политику | Set permission policy | —
`/approvals [list\|history [before-sequence]\|match test COMMAND\|revoke ID\|all\|unblock ID]` | Просмотр и отзыв правил | Manage grants and project denials | —
`/roots [list\|add ALIAS AGENT ABSOLUTE_DIRECTORY\|remove ALIAS]` | Внешние каталоги для чтения | Manage read-only reference directories | —
`/trust [on\|off]` | Доверие к папке | Manage directory trust | —
`/sandbox` | Границы изоляции | Show isolation limits | —
`/ask [question]` | Консультация | Ask a question | →
`/plan [task\|--show [VERSION]\|--history\|--approve VERSION\|--discard]` | Анализ без записи и согласование версии | Plan without edits and review a version | →
`/build [task]` | Правки с проверкой | Implement and verify | →
`/init` | Предпросмотр правил проекта | Preview project rules | —
`/add path[:from-to]` | Вложить файл или строки | Attach file or range | —
`/image [--inspect] [--compare] [--crop x,y,w,h] [--mask x,y,w,h] source [second] [question]` | Проверить PNG локально или отправить после подтверждения | Inspect PNGs locally or send once after review | →
`/drop [path]` | Убрать вложение | Remove attachment | —
`/search terms` | Поиск по индексу FTS5 | Find indexed terms | —
`/semantic terms` | Поиск по связанным понятиям | Search related concepts | —
`/symbol name` | Объявления в исходном коде | Find declarations | —
`/references name \| file:line:column` | Ссылки на символ | Find syntax occurrences or binding references | —
`/definition file:line:column` | Определение символа | Resolve definition | —
`/document file [--member path] [key]` | Чтение документа | Inspect a document | —
`/voice [status\|[ru\|en] [file path.wav]]` | Голосовой черновик с подтверждением | Review a local voice draft | →
`/context` | Состав и размер запроса | Inspect context and size | —
`/editor [text]` | Многострочный редактор | Edit a multiline prompt | →
`/diff [path]` | Сравнить изменения | Inspect changes | —
`/tree move SOURCE DEST \| delete SOURCE` | Проверить и перенести или удалить дерево (DOVETAIL_TREE=1) | Review and move or delete a tree (DOVETAIL_TREE=1) | —
`/checkpoint [name\|list\|restore NAME_OR_ID]` | Сохранить точку восстановления | Create a checkpoint | —
`/recover` | Проверить незавершённый патч и согласовать восстановление | Inspect and approve interrupted patch recovery | —
`/undo` | Отменить правку агента | Undo agent edit | —
`/redo` | Повторить правку | Redo agent edit | —
`/deps test` | Зависимости npm из кэша и тест в Docker | Offline npm install and test in Docker | —
`/test [command]` | Запустить проверку | Run a check | —
`/run command` | Подтвердить и выполнить | Approve and execute | —
`/review [path]` | Проверить изменения без записи | Review changes read-only | →
`/stop` | Прервать выполнение | Cancel current action | —
`/log` | Последние события терминала | Show recent terminal output | —
`/last` | Последний активный сеанс | Last active session | —
`/history [--before SEQ] [text]` | Поиск сообщений | Search messages | —
`/archive [on\|off]` | Архивирование сеанса | Archive or unarchive | —
`/rewind SEQ` | Ответвить диалог без правки файлов | Branch conversation, preserve files | —
`/sessions [query]` | Поиск сеансов | Search sessions | —
`/resume [id\|--last]` | Вернуться к истории | Resume a session | —
`/rename name` | Переименовать сеанс | Rename session | —
`/fork` | Ответвить историю | Fork session history | —
`/compact [focus]` | Сжать контекст | Compact context | —
`/clear` | Начать чистую сессию | Start fresh session | —
`/forget [id\|--project]` | Удалить выбранную историю | Forget selected history | —
`/export [path]` | Экспорт без секретов | Export redacted history | —
`/stats [http\|strategy\|strategyRun\|project\|profile\|model\|session\|agentId\|taskId\|teamId\|attemptId\|goalId\|role\|day\|month]` | Статистика проекта | Workspace usage breakdown | —
`/usage` | Расход токенов | Inspect token usage | —
`/cost [review ID\|reconcile ID input output [cached reasoning cacheWrite]]` | Стоимость и сверка резерва | Inspect cost or reconcile a pending charge | —
`/budget [amount currency [strict] \| day amount \| month amount]` | Лимит расходов | Set spending limit | —
`/autonomous AMOUNT USD GOAL \| resume ID` | Автономная цель | Run a goal across cycles with independent review | —
`/limits [steps actions minutes]` | Пределы запуска | Set run limits | —
`/goals` | Все цели | List goals | —
`/todo [add task]` | Открытые задания | Open tasks | →
`/goal [status\|edit\|pause\|resume\|stop\|approve\|compare] [ID] \| propose task \| experiment ID hypothesis \| -- task` | Цель, критерии и эксперименты | Set goal and criteria, compare experiments | →
`/tasks [add\|priority\|check\|constraint\|pause\|cancel\|start\|next\|done] [ID] [value]` | Цели и доказательства | Inspect goals and evidence | →
`/pause` | Приостановить задачу | Pause task | —
`/continue` | Возобновить работу | Continue task | →
`/memory [help\|list\|add\|save\|edit\|pin\|unpin\|withdraw\|forget] [args]` | Управление памятью и получателями | Manage memory and recipients | —
`/project [status\|set\|issue\|export] [args]` | Статус проекта и экспорт | Project status and export | —
`/autostatus [on\|off]` | Собирать состояние проекта | Track local project status | —
`/skills [find\|create\|edit\|run\|assign\|name] [args]` | Навыки | Skills and assignments | →
`/hooks [enable user\|enable project\|log\|off]` | Правила автоматизации | Automation rules | —
`/instructions [text\|off]` | Предпочтения текущего профиля | Session preferences | —
`/workflow [start\|on\|off\|status\|next\|run] [name\|id] [event] [args]` | Рабочие процессы | Reviewed workflows | →
`/commands [name] [args]` | Шаблоны команд | Browse command templates | →
`/mcp [action] [server]` | Серверы и инструменты MCP | Manage MCP servers | →
`/agent ID [open\|pause\|resume\|stop\|log]` | Адресат и управление | Select and control agent | —
`/mail [ID message]` | Доставка инструкций | Send or inspect queued instructions | —
`/jobs [list\|lost\|log ID\|stop ID\|detach ID\|input ID]` | Управление процессами | Inspect or stop background processes | —
`/background [--status\|--foreground\|[--name NAME] [--pty] command args...]` | Цель в фоне, активные задачи и запуск в Docker | Background active goal, inspect tasks or start an isolated command | —
`/team [single\|auto\|review\|team] [roster] [--depth 1\|2\|3]` | Стратегия делегирования | Delegation strategy | —
`/board [run\|retry KEY ROLE TEXT\|discard]` | Граф задач | Task graph | —
`/roster [list\|get\|create\|edit\|clone\|team\|import\|export]` | Специалисты и команды | Specialists and teams | —
`/agents` | Роли и исполнители | Show roles and agents | —
`/dashboard` | Панель команды · F6 | Team dashboard · F6 | —
`/palette` | Палитра команд · Ctrl+P | Command palette · Ctrl+P | —
`/follow` | Вернуться к текущим событиям | Follow latest activity | —
`/statusline [fields\|reset]` | Поля строки состояния | Status widgets | —
`/theme [plain\|dark\|light]` | Цвета вывода | Output colors | —
`/tell ID message` | Инструкция адресату | Message an agent | —
`/delegate role task` | Передать задачу исполнителю | Delegate a task | →
`/route [role profile]` | Настроить маршруты | Configure routes | —
`/compare profile,profile task` | Сравнить независимые решения | Compare solutions | →

Вводите `//` для буквального слэша. В меню стрелка → обозначает возможную передачу данных. Перед отправкой проверьте профиль и адрес.

Enter отправляет текст, Alt+Enter или Ctrl+J вставляет перенос строки. В буфере /editor Enter создаёт строку, Ctrl+S завершает редактирование, Esc отменяет. Ctrl+L очищает экран. Ctrl+C прерывает работу. На пустой строке в режиме ожидания Ctrl+C закрывает терминал.

Для защиты от случайного запуска команд при вставке используйте терминал с поддержкой bracketed paste. Для буфера обмена в простом режиме используйте /editor.

См. [поиск в истории, возврат к диалогу и удаление](history56.md) для примеров `/history --before`, `/rewind` и `/forget`.
