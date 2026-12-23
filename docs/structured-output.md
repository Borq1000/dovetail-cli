# Проверяемый формат ответа

Утилита `exec --schema` принимает одну схему JSON прямо в аргументе командной строки. Не указывайте секреты. Схема передаётся поставщику. Профиль должен явно поддерживать `capabilities.structuredOutput: "yes"`. При неизвестной возможности запрос блокируется. Каталог или отрицательная проба могут дополнительно ограничить профиль.

Пример PowerShell 7.3 и выше с обычной передачей аргументов Node.js

~~~powershell
$schema = '{"type":"object","properties":{"label":{"type":"string","enum":["yes","no"]}},"required":["label"],"additionalProperties":false}'
dovetail exec --profile lab --mode ask --permissions read-only --send prompt --json --schema $schema 'Is 2 + 2 equal to 4?'
~~~

Проверяется итоговое содержимое `message.assistant`. При использовании JSONL прочтите также `run.finished`, код 0 и состояние задачи. Промежуточные фрагменты структурированного ответа не выводятся. Недопустимый формат блокирует результат с кодом 5. Стоимость принятого ответа учитывается и при ошибке валидации. Проверка структуры не доказывает правильность утверждений.

Общий формат требует корневой объект с перечислением всех обязательных полей и `additionalProperties: false`. Вложение до восьми уровней, до 128 узлов и 16 КиБ. Допускаются объекты, массивы, числа, целые числа, логические значения, строки и строковые перечисления. Произвольные регулярные выражения и внешние ссылки не исполняются.

Сериализация использует [структурированные ответы OpenAI](https://developers.openai.com/api/docs/guides/structured-outputs) с `response_format.json_schema` в Chat и `text.format` в Responses, а также [формат Ollama](https://docs.ollama.com/capabilities/structured-outputs) через `format`. Форма запроса проверяется в test/structured.test.ts. Положительный и отрицательный ответы по локальному HTTP проверяет test/gateway.e2e.ts. Платная проверка не выполнялась.

