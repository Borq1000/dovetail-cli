"use client";

import { useEffect, useRef, useState } from "react";
import {
  ArrowDownLeft,
  ArrowUpRight,
  ArrowLeft,
  ChevronLeft,
  ChevronRight,
  CalendarDays,
  Check,
  Clock3,
  History,
  KeyRound,
  List,
  LogOut,
  RefreshCw,
  Search,
  X,
  Wallet,
  ChartPie,
  LockKeyhole,
  CalendarCheck,
} from "lucide-react";
import { stays } from "../../lib/stays";
import { summarize } from "../../lib/operations/index";
import s from "./host.module.css";

type Booking = {
  id: string;
  stayId: string;
  checkIn: string;
  checkOut: string;
  guests: number;
  total: number;
};
type Snapshot = {
  bookings: Booking[];
  events: { id: string; bookingId: string; action: string; at: string }[];
};
type Change = {
  action: "move" | "cancel";
  id: string;
  expectedCheckIn: string;
  expectedCheckOut: string;
  checkIn?: string;
  checkOut?: string;
};
const money = (sum: number) => sum.toLocaleString("ru-RU") + " ₽";
const today = () =>
  new Intl.DateTimeFormat("sv-SE", { timeZone: "Europe/Moscow" }).format(
    new Date(),
  );
const offset = (day: string, n: number) =>
  new Date(Date.parse(day) + n * 86400000).toISOString().slice(0, 10);
const short = (day: string) =>
  new Date(day + "T12:00:00").toLocaleDateString("ru-RU", {
    day: "numeric",
    month: "short",
    year: "numeric",
  });
const period = (a: string, b: string) => short(a) + " — " + short(b);
const find = (id: string) => stays.find((stay) => stay.id === id)!;
const types: Record<string, string> = {
  move: "Перенос дат",
  cancel: "Отмена брони",
  create: "Новая бронь",
  book: "Новая бронь",
  moved: "Перенос дат",
  cancelled: "Отмена брони",
  created: "Новая бронь",
};

async function request(key: string, change?: Change) {
  const res = await fetch("/api/host", {
    cache: "no-store",
    redirect: "error",
    method: change ? "POST" : "GET",
    headers: {
      "X-Host-Key": key,
      ...(change ? { "Content-Type": "application/json" } : {}),
    },
    body: change ? JSON.stringify(change) : undefined,
  });
  const result = await res.json().catch(() => null);
  if (!res.ok || !result)
    throw new Error(result?.error || "Не удалось связаться с сервером.");
  return result;
}
const reason = (error: unknown) =>
  error instanceof Error && !(error instanceof TypeError)
    ? error.message
    : "Нет связи с сервером. Обновите список перед повторной попыткой.";

function Edit({
  booking: b,
  close,
  submit,
  busy,
}: {
  booking: Booking;
  close: () => void;
  submit: (v: Change) => Promise<void>;
  busy: boolean;
}) {
  const ref = useRef<HTMLDialogElement>(null);
  const [arrival, setArrival] = useState(b.checkIn);
  const [departure, setDeparture] = useState(b.checkOut);
  const [action, confirm] = useState<Change["action"]>();
  const [error, warn] = useState("");
  useEffect(() => {
    const dialog = ref.current!;
    dialog.showModal();
    return () => dialog.close();
  }, []);
  const stay = find(b.stayId);
  const nights = (Date.parse(departure) - Date.parse(arrival)) / 86400000;
  const valid =
    arrival >= today() &&
    nights >= 1 &&
    nights <= 365 &&
    (arrival !== b.checkIn || departure !== b.checkOut);
  return (
    <dialog
      ref={ref}
      aria-labelledby="edit-title"
      onCancel={(e) => {
        e.preventDefault();
        if (!busy) close();
      }}
      onClick={(e) => {
        if (e.target === e.currentTarget && !busy) close();
      }}
    >
      <article className={s.edit}>
        <div className={s.row}>
          <h2 id="edit-title">
            {action === "cancel"
              ? "Отменить бронь?"
              : action
                ? "Перенести бронь?"
                : "Управление бронью"}
          </h2>
          <button disabled={busy} onClick={close} aria-label="Закрыть">
            <X />
          </button>
        </div>
        <div className={s.identity}>
          <img src={"/stays/" + stay.id + ".jpg"} alt="" />
          <div>
            <b>{stay.title}</b>
            <p>
              № {b.id.slice(0, 8)} · Гостей {b.guests}
            </p>
          </div>
        </div>
        <div className={s.summary}>
          {period(b.checkIn, b.checkOut)}
          <b>{money(b.total)}</b>
        </div>
        {!action ? (
          <>
            <div className={s.fields}>
              <label>
                Заезд
                <input
                  type="date"
                  min={today()}
                  max="9999-12-30"
                  value={arrival}
                  onChange={(e) => setArrival(e.target.value)}
                />
              </label>
              <label>
                Выезд
                <input
                  type="date"
                  min={arrival ? offset(arrival, 1) : today()}
                  max="9999-12-31"
                  value={departure}
                  onChange={(e) => setDeparture(e.target.value)}
                />
              </label>
            </div>
            <p>Выберите новые даты в пределах 365 ночей.</p>
            <button
              className={s.primary}
              disabled={!valid}
              onClick={() => confirm("move")}
            >
              Изменить даты
            </button>
            <button className={s.danger} onClick={() => confirm("cancel")}>
              Отменить бронь
            </button>
          </>
        ) : (
          <>
            {action === "cancel" ? (
              <p>
                Дом станет доступен для новых бронирований. Вернуть бронь
                автоматически нельзя.
              </p>
            ) : (
              <>
                <p>Новые даты и стоимость</p>
                <div className={s.summary}>
                  {period(arrival, departure)}
                  <b>{money(nights * stay.price)}</b>
                </div>
              </>
            )}
            {error && <p role="alert">{error}</p>}
            <button
              className={s.primary}
              disabled={busy}
              onClick={async () => {
                warn("");
                try {
                  await submit({
                    action,
                    id: b.id,
                    expectedCheckIn: b.checkIn,
                    expectedCheckOut: b.checkOut,
                    ...(action === "move"
                      ? { checkIn: arrival, checkOut: departure }
                      : {}),
                  });
                } catch (e) {
                  warn(reason(e));
                }
              }}
            >
              {busy
                ? "Сохраняем…"
                : action === "cancel"
                  ? "Подтвердить отмену"
                  : "Подтвердить перенос"}
            </button>
            <button
              className={s.danger}
              disabled={busy}
              onClick={() => {
                confirm(undefined);
                warn("");
              }}
            >
              Назад
            </button>
          </>
        )}
      </article>
    </dialog>
  );
}

export default function Host() {
  const key = useRef("");
  const [data, setData] = useState<Snapshot>();
  const [busy, working] = useState(false);
  const [notice, notify] = useState("");
  const [error, warn] = useState("");
  const [start, select] = useState("");
  const [search, query] = useState("");
  const [active, edit] = useState<Booking>();
  const [tab, go] = useState(0);
  function logout() {
    key.current = "";
    setData(undefined);
    edit(undefined);
    query("");
    go(0);
    warn("");
    notify("");
  }
  async function load(secret: string) {
    working(true);
    warn("");
    notify("");
    try {
      const result = await request(secret);
      if (!key.current) select(today());
      key.current = secret;
      setData(result);
    } catch (e) {
      warn(reason(e));
    } finally {
      working(false);
    }
  }
  async function submit(change: Change) {
    working(true);
    warn("");
    notify("");
    try {
      const response = await request(key.current, change);
      if (!response.ok) throw new Error("Сервер не подтвердил операцию.");
      edit(undefined);
      try {
        setData(await request(key.current));
        if (change.checkIn) select(change.checkIn);
        notify(change.action === "cancel" ? "Бронь отменена" : "Даты изменены");
      } catch {
        logout();
        warn("Изменения сохранены. Войдите снова, чтобы обновить данные.");
      }
    } finally {
      working(false);
    }
  }
  const header = (
    <header className={s.top}>
      <a href="/">
        <ArrowLeft size={18} />
        <span>тихо</span>К каталогу
      </a>
      {data && (
        <div>
          <button
            disabled={busy}
            onClick={() => load(key.current)}
            aria-label="Обновить"
          >
            <RefreshCw size={18} />
          </button>
          <button disabled={busy} onClick={logout}>
            <LogOut size={18} />
            Выйти
          </button>
        </div>
      )}
    </header>
  );
  if (!data)
    return (
      <main className={s.page}>
        {header}
        <section className={s.login}>
          <img src="/stays/7.jpg" alt="" />
          <form
            onSubmit={(e) => {
              e.preventDefault();
              const input = e.currentTarget.elements.namedItem(
                "secret",
              ) as HTMLInputElement;
              void load(input.value);
              input.value = "";
            }}
          >
            <div className={s.badge}>
              <KeyRound size={23} />
            </div>
            <h1>Кабинет хозяина</h1>
            <p>
              Календарь, стоимость бронирований и управление заездами в одном
              месте.
            </p>
            <label>
              Ключ доступа
              <input
                name="secret"
                type="password"
                autoComplete="off"
                disabled={busy}
                required
                placeholder="Введите ключ хозяина"
              />
            </label>
            {error && <p role="alert">{error}</p>}
            <button className={s.primary} disabled={busy}>
              {busy ? "Проверяем…" : "Войти"}
              <ArrowUpRight size={20} />
            </button>
            <p className={s.note}>
              <LockKeyhole size={15} />
              При обновлении страницы ключ потребуется снова.
            </p>
          </form>
        </section>
      </main>
    );

  const stats = summarize(stays, data.bookings, start, 14);
  const byId = new Map(data.bookings.map((b) => [b.id, b]));
  const matches = data.bookings
    .filter((b) =>
      (b.id + " " + find(b.stayId).title + " " + b.checkIn + " " + b.checkOut)
        .toLowerCase()
        .includes(search.trim().toLowerCase()),
    )
    .sort((a, b) => a.checkIn.localeCompare(b.checkIn));
  return (
    <main className={s.page}>
      {header}
      <div className={s.heading}>
        <h1>Бронирования</h1>
        <div className={s.period}>
          <button onClick={() => select(today())}>Сегодня</button>
          <button
            aria-label="Предыдущие 14 дней"
            disabled={start < "0001-01-15"}
            onClick={() => select(offset(start, -14))}
          >
            <ChevronLeft size={19} />
          </button>
          <label>
            <CalendarDays size={18} />
            {period(start, stats.days[13])}
            <input
              type="date"
              aria-label="Начало периода"
              min="0001-01-01"
              max="9999-12-18"
              value={start}
              onClick={(e) => {
                try {
                  e.currentTarget.showPicker?.();
                } catch {}
              }}
              onChange={(e) => {
                if (e.target.value && e.target.validity.valid)
                  select(e.target.value);
              }}
            />
          </label>
          <button
            aria-label="Следующие 14 дней"
            disabled={start > "9999-12-04"}
            onClick={() => select(offset(start, 14))}
          >
            <ChevronRight size={19} />
          </button>
        </div>
      </div>
      {notice && (
        <div role="status" className={s.notice}>
          <Check size={18} />
          {notice}
        </div>
      )}
      {error && <p role="alert">{error}</p>}
      <section className={s.tiles} aria-label="Показатели за 14 дней">
        <article>
          <span>
            <ChartPie />
            Загрузка
          </span>
          <strong>{stats.occupancy}%</strong>
          <div className={s.track}>
            <i style={{ width: stats.occupancy + "%" }} />
          </div>
        </article>
        <article>
          <span>
            <Wallet />
            Стоимость ночей
          </span>
          <strong>{money(stats.revenue)}</strong>
          <p>Забронировано ночей · {stats.nights}</p>
        </article>
        <article>
          <span>
            <ArrowDownLeft />
            Заезды
          </span>
          <strong>{stats.arrivals}</strong>
          <p>За 14 дней</p>
        </article>
        <article>
          <span>
            <ArrowUpRight />
            Выезды
          </span>
          <strong>{stats.departures}</strong>
          <p>За 14 дней</p>
        </article>
      </section>
      <div className={s.tabs}>
        {(
          [
            ["Календарь", CalendarDays],
            ["Все брони", List],
            ["История", History],
          ] as const
        ).map(([label, Icon], index) => (
          <button
            key={label}
            aria-pressed={tab === index}
            onClick={() => go(index)}
          >
            <Icon size={18} />
            {label}
          </button>
        ))}
      </div>
      {tab === 0 && (
        <>
          <div
            className={s.scroll}
            tabIndex={0}
            aria-label="Календарь по домам"
          >
            <div className={s.calendar}>
              <div className={s.line}>
                <div className={s.stay}>Дома · {stays.length}</div>
                {stats.days.map((day) => (
                  <div key={day} className={s.day} data-today={day === today()}>
                    {new Date(day + "T12:00:00").toLocaleDateString("ru-RU", {
                      weekday: "short",
                    })}
                    <strong>{day.slice(-2)}</strong>
                  </div>
                ))}
              </div>
              {stats.rows.map((row) => {
                const stay = find(row.stayId);
                return (
                  <div key={stay.id} className={s.line}>
                    <div className={s.stay}>
                      <img src={"/stays/" + stay.id + ".jpg"} alt="" />
                      <span>
                        {stay.title}
                        <em>
                          {money(row.revenue)} · {row.nights} н.
                        </em>
                      </span>
                    </div>
                    {row.cells.map((id, i) => (
                      <div
                        key={i}
                        className={s.cell}
                        data-weekend={[0, 6].includes(
                          new Date(stats.days[i] + "T12:00:00").getDay(),
                        )}
                        style={{ gridColumn: i + 2 }}
                      />
                    ))}
                    {row.cells.map((id, i) => {
                      if (id === null || row.cells[i - 1] === id) return null;
                      const b = byId.get(id)!;
                      const end = row.cells.findIndex(
                        (other, j) => j > i && other !== id,
                      );
                      const span = (end < 0 ? 14 : end) - i;
                      const title =
                        stay.title +
                        " · " +
                        period(b.checkIn, b.checkOut) +
                        " · " +
                        money(b.total);
                      return (
                        <button
                          key={id}
                          disabled={busy}
                          className={s.block}
                          style={{ gridColumn: i + 2 + " / span " + span }}
                          title={title}
                          aria-label={title}
                          onClick={() => edit(b)}
                        >
                          {span === 1 ? (
                            <CalendarCheck size={16} />
                          ) : (
                            <span>
                              № {id.slice(0, 6)}
                              {span >= 4 ? " · " + money(b.total) : ""}
                            </span>
                          )}
                        </button>
                      );
                    })}
                  </div>
                );
              })}
            </div>
          </div>
          <p className={s.note}>
            <CalendarCheck size={17} />
            Нажмите на бронь, чтобы изменить даты или отменить её. День выезда
            свободен для нового заезда.
          </p>
        </>
      )}
      {tab === 1 && (
        <>
          <label className={s.search}>
            <Search size={19} />
            <input
              aria-label="Найти бронь"
              type="search"
              value={search}
              onChange={(e) => query(e.target.value)}
              placeholder="Дом, номер брони или дата"
            />
          </label>
          {!matches.length && (
            <p className={s.blank}>Бронирований не найдено</p>
          )}
          {matches.map((b) => (
            <button
              key={b.id}
              className={s.item}
              disabled={busy}
              onClick={() => edit(b)}
            >
              <img src={"/stays/" + b.stayId + ".jpg"} alt="" />
              <span>
                {find(b.stayId).title}
                <em>№ {b.id.slice(0, 8)}</em>
              </span>
              <span>
                {period(b.checkIn, b.checkOut)}
                <em>Гостей · {b.guests}</em>
              </span>
              <b>{money(b.total)}</b>
              <ChevronRight size={18} />
            </button>
          ))}
        </>
      )}
      {tab === 2 && (
        <>
          {!data.events.length && (
            <p className={s.blank}>История изменений пока пуста</p>
          )}
          {[...data.events]
            .sort((a, b) => Date.parse(b.at) - Date.parse(a.at))
            .map((event) => {
              const b = byId.get(event.bookingId);
              return (
                <div key={event.id} className={s.event}>
                  <Clock3 size={20} />
                  <span>
                    {types[event.action] || event.action}
                    <em>
                      {b ? find(b.stayId).title + " · " : ""}№{" "}
                      {event.bookingId.slice(0, 8)}
                    </em>
                  </span>
                  <time dateTime={event.at}>
                    {new Date(event.at).toLocaleString("ru-RU", {
                      timeZone: "Europe/Moscow",
                      dateStyle: "medium",
                      timeStyle: "short",
                    })}{" "}
                    мск
                  </time>
                </div>
              );
            })}
        </>
      )}
      {active && (
        <Edit
          booking={active}
          close={() => edit(undefined)}
          submit={submit}
          busy={busy}
        />
      )}
    </main>
  );
}
