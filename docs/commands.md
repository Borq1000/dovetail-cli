# Dovetail Code

Команда | Действие | Action | Возможен запрос
---|---|---|---
`/help [command]` | Справка по командам | Show command help | —
`/status` | Текущий сеанс и права | Show session and permissions | —
`/doctor [--probe]` | Диагностика, проба может быть платной | Diagnose setup, probe may cost money | →
`/exit` | Сохранить сессию и выйти | Save and exit | —
`/connect [provider]` | Подключить профиль | Configure a profile | —
`/providers` | Поставщики и профили | List providers and profiles | —
`/models [provider]` | Каталог моделей | List models | →
`/model [profile]` | Выбор профиля и перенос данных | Switch profile and review handoff | —
`/effort [level]` | Глубина рассуждения | Set reasoning effort | —
`/profile` | Параметры модели | Show model settings | —
`/permissions [read-only\|ask\|workspace\|custom]` | Изменить политику | Set permission policy | —
`/trust [on\|off]` | Доверие к папке | Manage directory trust | —
`/sandbox` | Границы изоляции | Show isolation limits | —
`/ask [question]` | Консультация | Ask a question | →
`/plan [task]` | Анализ без записи | Plan without edits | →
`/build [task]` | Правки с проверкой | Implement and verify | →
`/init` | Предпросмотр правил проекта | Preview project rules | —
`/add path[:from-to]` | Вложить файл или строки | Attach file or range | —
`/image source question` | Отправить один PNG после подтверждения | Send a reviewed PNG once | →
`/drop [path]` | Убрать вложение | Remove attachment | —
`/context` | Состав и размер запроса | Inspect context and size | —
`/editor [text]` | Многострочный редактор | Edit a multiline prompt | →
`/diff [path]` | Сравнить изменения | Inspect changes | —
`/checkpoint [name\|list\|restore NAME_OR_ID]` | Сохранить точку восстановления | Create a checkpoint | —
`/recover` | Проверить незавершённый патч и согласовать восстановление | Inspect and approve interrupted patch recovery | —
`/undo` | Отменить правку агента | Undo agent edit | —
`/redo` | Повторить правку | Redo agent edit | —
`/test [command]` | Запустить проверку | Run a check | —
`/run command` | Подтвердить и выполнить | Approve and execute | —
`/review [path]` | Проверить изменения без записи | Review changes read-only | →
`/stop` | Прервать выполнение | Cancel current action | —
`/log` | Последние события терминала | Show recent terminal output | —
`/sessions [query]` | Поиск сеансов | Search sessions | —
`/resume [id\|--last]` | Вернуться к истории | Resume a session | —
`/rename name` | Переименовать сеанс | Rename session | —
`/fork` | Ответвить историю | Fork session history | —
`/compact [focus]` | Сжать контекст | Compact context | —
`/clear` | Начать чистую сессию | Start fresh session | —
`/forget [id\|--project]` | Удалить выбранную историю | Forget selected history | —
`/export [path]` | Экспорт без секретов | Export redacted history | —
`/usage` | Расход токенов | Inspect token usage | —
`/cost [reconcile ID input output [cached reasoning]]` | Стоимость и сверка резерва | Inspect cost or reconcile a pending charge | —
`/budget [amount currency]` | Лимит расходов | Set spending limit | —
`/limits [steps actions minutes]` | Пределы запуска | Set run limits | —
`/goal [task]` | Долгая задача и критерии | Set goal and criteria | →
`/tasks [add\|priority\|check\|constraint\|cancel\|start\|next\|done] [ID] [value]` | Цели и доказательства | Inspect goals and evidence | →
`/pause` | Приостановить задачу | Pause task | —
`/continue` | Возобновить работу | Continue task | →
`/memory [add\|forget] [text]` | Память проекта | Manage project memory | —
`/skills [name] [args]` | Навыки | Inspect skills | →
`/commands [name] [args]` | Шаблоны команд | Browse command templates | →
`/mcp [action] [server]` | Серверы и инструменты MCP | Manage MCP servers | →
`/agents` | Роли и исполнители | Show roles and agents | —
`/delegate role task` | Передать задачу исполнителю | Delegate a task | →
`/route [role profile]` | Настроить маршруты | Configure routes | —
`/compare profile,profile task` | Сравнить независимые решения | Compare solutions | →

Вводите `//` для буквального слэша. В меню стрелка → обозначает возможную передачу данных. Перед отправкой проверьте профиль и адрес.

Enter отправляет текст, Alt+Enter или Ctrl+J вставляет перенос строки. В буфере /editor Enter создаёт строку, Ctrl+S завершает редактирование, Esc отменяет. Ctrl+L очищает экран. Ctrl+C прерывает работу. На пустой строке в режиме ожидания Ctrl+C закрывает терминал.

Для защиты от случайного запуска команд при вставке используйте терминал с поддержкой bracketed paste. Для буфера обмена в простом режиме используйте /editor.
