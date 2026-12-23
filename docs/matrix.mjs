import fs from "node:fs";
const lines = fs.readFileSync("mds/task.md", "utf8").split(/\r?\n/);
const status = JSON.parse(fs.readFileSync("docs/evidence.json", "utf8"));
let out =
  "# Dovetail Code • состояние проекта\n\n[Вторая итерация](ITERATION_2_STATUS.md) и [309 дополнительных проверок](FEATURE_MATRIX_V2.md) ведутся отдельно. Ниже сохранены исходные доказательства для [первой редакции](mds/task.md) до аудита 91d0886. Исходное состояние — только этот файл, без Git и исходников. Среда Windows, PowerShell, Node 22.16 и локальный Node 24.24, Docker Desktop. Выпуск 1.0 не подтверждён.\n\nДля продолжения см. [план](ROADMAP.md), [проверки](TEST_REPORT.md) и [ограничения](KNOWN_ISSUES.md). Обновлять docs/evidence.json и запускать node docs/matrix.mjs. Состояния verified, simulated, blocked и pending относятся к указанным проверкам. Дата, среда, команды и следующие действия — в TEST_REPORT.md и ROADMAP.md. Номер указывает на полный текст условия, включая все части абзаца.\n";
let code = false;
for (let [i, line] of lines.entries()) {
  if (line.startsWith("```")) code = !code;
  if (
    code ||
    !line || line===">" || line.startsWith("| Действие ") ||
    line.startsWith("```") ||
    (i < 10 && ![2,4,6].includes(i)) ||
    i >= 378 ||
    /^\| (?:-|Команда|Пакет|Профиль |Группа |Сущность |Этап |ID )/.test(line)
  )
    continue;
  if (line.startsWith("#")) {
    out +=
      "\n" +
      (i === 2 ? "## Основная цель" : line) +
      "\n\n| ТЗ | Требование | Статус и проверка |\n|---|---|---|\n";
    continue;
  }
  if (!status[i+1]) throw Error("Missing evidence for line " + (i+1));
  let label = line
    .replace(/\[([^\]]+)\]\([^)]+\)/g, "$1")
    .replace(/^([> |-]+|\d+\. )/, "")
    .replace(/\s*\|\s*/g, " · ")
    .replace(/\s+/g, " ");
  out +=
    "| [L" +
    (i + 1) +
    "](mds/task.md#L" +
    (i + 1) +
    ") | " +
    (label.length > 160
      ? label.slice(0, 160).replaceAll("`", "") + "…"
      : label) +
    " | " +
    (status[i + 1] || "Открыто") +
    " |\n";
}
fs.writeFileSync("STATUS.md", out);
