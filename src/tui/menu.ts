import { commands } from "./registry.js";
import { line } from "./input.js";
import width from "string-width";
import type { Status } from "./index.js";
import { fit } from "./input.js";

function distance(a: string, b: string) {
  let row = Array.from({ length: b.length + 1 }, (_, i) => i);
  for (const letter of a) {
    const next = [row[0] + 1];
    for (let i = 0; i < b.length; i++)
      next.push(
        Math.min(next[i] + 1, row[i + 1] + 1, row[i] + Number(letter !== b[i])),
      );
    row = next;
  }
  return row[b.length];
}
export function suggest(name: string) {
  const needle = name.replace(/^\//, "").toLowerCase().slice(0, 40);
  return commands
    .map((c) => c.name)
    .sort((a, b) => distance(needle, a) - distance(needle, b))
    .slice(0, 3)
    .map((n) => "/" + n);
}

export function menu(
  query = "",
  recipient = "profile",
  lang: "ru" | "en" = "ru",
  unavailable?: (name: string) => string | undefined,
  route?: (name: string) => string | undefined,
) {
  const needle = query.replace(/^\//, "").toLowerCase();
  return commands
    .filter((c) =>
      [c.name, c.description, c.en].some((t) =>
        t.toLowerCase().includes(needle),
      ),
    )
    .sort(
      (a, b) =>
        Number(b.name === needle) - Number(a.name === needle) ||
        Number(b.name.startsWith(needle)) - Number(a.name.startsWith(needle)),
    )
    .map((c) => {
      const reason = unavailable?.(c.name);
      const title = [
        "/" + c.name,
        c.network ? "→ " + (route?.(c.name) ?? recipient) : "",
        reason ? "× " + reason : "",
        c.args,
        lang === "en" ? c.en : c.description,
      ];
      return {
        value: "/" + c.name,
        label: line(title.filter(Boolean).join("  ")),
      };
    });
}
export function help(
  query = "",
  recipient = "profile",
  lang: "ru" | "en" = "ru",
  route?: (name: string) => string | undefined,
) {
  const rows = menu(query, recipient, lang, undefined, route);
  return rows.length
    ? rows.map((r) => r.label).join("\n")
    : suggest(query).join("  ");
}

export function reference() {
  return [
    "# Dovetail Code",
    "",
    "Команда | Действие | Action | Возможен запрос",
    "---|---|---|---",
    ...commands.map((c) =>
      [
        "`" + ["/" + c.name, c.args].filter(Boolean).join(" ") + "`",
        c.description,
        c.en,
        c.network ? "→" : "—",
      ]
        .join(" | ")
        .replaceAll(/(?<=\w)\|(?=\w|-)/g, "\\|"),
    ),
    "",
    "Вводите `//` для буквального слэша. В меню стрелка → обозначает возможную передачу данных. Перед отправкой проверьте профиль и адрес.",
    "",
    "Enter отправляет текст, Alt+Enter или Ctrl+J вставляет перенос строки. В буфере /editor Enter создаёт строку, Ctrl+S завершает редактирование, Esc отменяет. Ctrl+L очищает экран. Ctrl+C прерывает работу. На пустой строке в режиме ожидания Ctrl+C закрывает терминал.",
    "",
    "Для защиты от случайного запуска команд при вставке используйте терминал с поддержкой bracketed paste. Для буфера обмена в простом режиме используйте /editor.",
    "",
  ].join("\n");
}
export const widgets = [
  "model",
  "mode",
  "step",
  "isolation",
  "context",
  "usage",
  "background",
] as const;
export type Widget = (typeof widgets)[number];
export function statusFields(value: unknown): Widget[] | undefined {
  if (value === undefined) return;
  if (
    !Array.isArray(value) ||
    !value.length ||
    new Set(value).size !== value.length ||
    value.some((v) => !widgets.includes(v))
  )
    throw Error("/statusline " + widgets.join(" ") + " | reset");
  return value;
}
export function statusLine(state: Status, columns: number, order?: Widget[]) {
  const { model, mode, step, warning, isolation, context, usage, background } =
    state;
  const percent = context?.match(/^~?\d+%/)?.[0];
  // Warnings have priority even if the configured widgets fill the row.
  const available = warning ? columns - width(warning) - 3 : columns;
  if (warning && available < 4) return fit(warning, columns);
  const fields = (
    order
      ? order.map((k) => state[k])
      : [
          model,
          mode,
          step,
          ...(columns >= 70
            ? [isolation, context, usage, background]
            : columns >= 40
              ? [percent]
              : []),
        ]
  ).filter((x): x is string => !!x);
  while (fields.length > 1 && fields.length * 5 - 3 > available) fields.pop();
  let remaining = available - (fields.length - 1) * 3;
  // Keep the byte count and unit together. At small widths show just the
  // percentage rather than a prefix of a potentially much larger number.
  const index = context && percent ? fields.indexOf(context) : -1;
  const label =
    context &&
    index >= 0 &&
    width(context) + 5 * (fields.length - 1) <= remaining
      ? context
      : (percent ?? "");
  const reserved = width(label);
  const parts: string[] = [];
  for (const [i, x] of fields.entries()) {
    const budget =
      i < index
        ? Math.floor((remaining - reserved) / (fields.length - i - 1))
        : Math.floor(remaining / (fields.length - i));
    const part = i === index ? label : fit(x, budget);
    parts.push(part);
    remaining -= width(part);
  }
  if (warning) parts.splice(order ? 0 : 3, 0, warning);
  return fit(parts.filter(Boolean).join(" · "), columns);
}
