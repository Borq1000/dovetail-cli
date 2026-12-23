import type { Strategy } from "./board.js";
import type { Profile } from "../providers/index.js";
import {
  COMPLETION_REQUESTS,
  price,
  strictReservation,
} from "../store/ledger.js";
import { contextLimit, defaultOutput } from "../providers/capabilities.js";

type Resources = {
  room: number;
  coordinationBytes?: number;
  remainingMicros?: number | null;
  requestMicros?: number | null;
  maxSteps?: number;
  maxActions?: number;
};

// Forecast for the currently selected profile only. Actual per-request
// reservations still run for every role and every attempt.
export function forecastRequest(
  p: Profile | undefined,
  limit?: { currency: string; strict?: boolean },
) {
  if (!p || !p.tariff || (limit && limit.currency !== p.tariff.currency))
    return null;
  try {
    const output = defaultOutput(p);
    const cost = price(
      { input: contextLimit(p) - output, output },
      p.tariff,
      true,
    );
    return limit?.strict ? strictReservation(p.tariff, cost, p) : cost;
  } catch {
    return null;
  }
}

export function assessStrategy(text: string, resources: Resources) {
  const subject = text.normalize("NFC").toLowerCase();
  const files = new Set(subject.match(/[\p{L}\p{N}_/-]+\.[\p{L}\p{N}_-]+/gu))
    .size;
  const modules = [
    /\b(?:backend|back-end|server)\b|бэкенд|бекенд|серверн/u,
    /\b(?:frontend|front-end|client|ui)\b|фронтенд|клиентск/u,
    /\b(?:database|sql|schema)\b|баз[ауые] данных/u,
    /\b(?:docs|documentation)\b|документац/u,
  ].filter((re) => re.test(subject)).length;
  const independent =
    /\b(?:independent(?:ly)?|parallel(?:ize|ly)?|concurrently)\b|параллел|независим/u.test(
      subject,
    );
  const dependent =
    /\b(?:sequential(?:ly)?|depends on|one at a time|same file|in order)\b|последовательно|по очереди|зависит от|од(?:ин и тот же|ном и том же) файл/u.test(
      subject,
    );
  const risk =
    /\b(?:security|auth(?:entication|orization)?|migration|refactor(?:ing)?|review|permissions?|rollback|billing|concurrency)\b|безопас|ревью|миграц|рефактор|авторизац|аутентификац|права доступа|оплат/u.test(
      subject,
    );
  const solo =
    /\b(?:do\s+not|don['’]t)\s+(?:delegate|(?:use|spawn|launch)\s+(?:(?:any|other)\s+)?(?:sub[- ]?agents?|agents?|workers?))\b/u.test(
      subject,
    ) ||
    /\b(?:no|avoid|without)\s+(?:sub[- ]?agents?|multiple agents|delegation|parallelism)\b/u.test(
      subject,
    ) ||
    /не\s+(?:распараллел|делегир)|без\s+(?:субагентов|делегирования)/u.test(
      subject,
    ) ||
    /не\s+(?:использу|запуска|создава|привлека)й(?:те)?\s+(?:других\s+)?(?:суб)?агент/u.test(
      subject,
    );
  const arrangement: Strategy = solo
    ? "single"
    : !dependent &&
        (modules > 1 || (independent && (files > 2 || subject.length > 360)))
      ? "team"
      : risk || files > 2 || (dependent && modules > 1)
        ? "review"
        : "single";
  const coordinationBytes = resources.coordinationBytes ?? 0;
  const room = Math.max(0, resources.room - coordinationBytes);
  // One plan, one dispatch and a report from the coordinator. At least
  // one response per specialist. No assumption of equal task durations.
  const calls = arrangement === "team" ? 5 : arrangement === "review" ? 4 : 1;
  const unit = resources.requestMicros;
  const cost = (n: number) =>
    unit != null && Number.isSafeInteger(unit * n) ? unit * n : null;
  const estimatedMicros = cost(calls);
  // The final answer already counts as one request. The ledger also holds
  // the verification slot throughout delegation, even if it goes unused.
  const requiredMicros = cost(
    arrangement === "single" ? calls : calls - 1 + COMPLETION_REQUESTS,
  );
  const money = resources.remainingMicros;
  const reason = solo
    ? "no-delegation"
    : arrangement === "single"
      ? "local-change"
      : room < 4096
        ? "context"
        : (resources.maxSteps ?? 3) < 3 || (resources.maxActions ?? 2) < 2
          ? "turn-limit"
          : money === null || (money !== undefined && requiredMicros === null)
            ? "unknown-cost"
            : money !== undefined &&
                requiredMicros !== null &&
                money < requiredMicros
              ? "budget"
              : arrangement === "team"
                ? "parallel-work"
                : dependent
                  ? "ordered-work"
                  : "review";
  const recommended: Strategy =
    reason === "parallel-work"
      ? "team"
      : reason === "review" || reason === "ordered-work"
        ? "review"
        : "single";
  return {
    recommended,
    reason,
    arrangement,
    files,
    modules,
    independent,
    dependent,
    risk,
    room,
    coordinationBytes,
    calls,
    estimatedMicros,
    requiredMicros,
    remainingMicros: money,
  };
}
