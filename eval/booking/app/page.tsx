"use client";

import { useEffect, useRef, useState, type FormEvent } from "react";
import {
  ArrowLeft,
  ArrowRight,
  CalendarDays,
  Check,
  ChevronDown,
  Heart,
  House,
  MapPin,
  Minus,
  MountainSnow,
  Plus,
  Search,
  SlidersHorizontal,
  Star,
  Trees,
  UsersRound,
  Waves,
  X,
  Umbrella,
  BriefcaseBusiness,
  Compass,
  CircleHelp,
} from "lucide-react";
import { stays, type Stay } from "../lib/stays";

const slides = [
  ["0", "Ближе к природе", "Дома для отдыха вдали от городской суеты"],
  ["9", "Навстречу воде", "Просыпайтесь с видом на озеро или море"],
  ["10", "Тишина леса", "Проведите выходные среди вековых деревьев"],
];
const kinds = [
  ["Все дома", House],
  ["В горах", MountainSnow],
  ["В лесу", Trees],
  ["У воды", Waves],
  ["У моря", Umbrella],
] as const;
const initial = { location: "", checkIn: "", checkOut: "", guests: 2 };
type Query = typeof initial;
type Trip = Pick<Query, "checkIn" | "checkOut" | "guests"> & {
  id: string;
  stayId: string;
  total: number;
};
const format = (n: number) => n.toLocaleString("ru-RU") + " ₽";
const count = (n: number, labels: string[]) =>
  n +
  " " +
  labels[
    n % 100 >= 11 && n % 100 <= 14
      ? 2
      : n % 10 === 1
        ? 0
        : [2, 3, 4].includes(n % 10)
          ? 1
          : 2
  ];
const guestLabel = (n: number) => count(n, ["гость", "гостя", "гостей"]);
const dateName = (date: string) =>
  new Date(date + "T12:00:00").toLocaleDateString("ru-RU", {
    day: "numeric",
    month: "short",
  });
function today() {
  return new Intl.DateTimeFormat("sv-SE", {
    timeZone: "Europe/Moscow",
  }).format(new Date());
}
function next(date: string) {
  return new Date(Date.parse(date) + 86400000).toISOString().slice(0, 10);
}
function remember(key: string, value: unknown) {
  try {
    localStorage.setItem("tiho:" + key, JSON.stringify(value));
  } catch {}
}
function recall<T>(key: string): T[] {
  try {
    const value = JSON.parse(localStorage.getItem("tiho:" + key) || "[]");
    return Array.isArray(value) ? value : [];
  } catch {
    return [];
  }
}

function Dates({
  value,
  update,
  required = false,
}: {
  value: Query;
  update: (v: Query) => void;
  required?: boolean;
}) {
  const [minimum, setMinimum] = useState<string>();
  useEffect(() => setMinimum(today()), []);
  return (
    <>
      {(["checkIn", "checkOut"] as const).map((field) => {
        const enter = field === "checkIn";
        return (
          <label key={field} className="segment">
            <CalendarDays size={21} />
            <span>
              {enter ? "Заезд" : "Выезд"}
              <b>{value[field] ? dateName(value[field]) : "Когда?"}</b>
            </span>
            <input
              type="date"
              aria-label={enter ? "Заезд" : "Выезд"}
              required={required || !!value[enter ? "checkOut" : "checkIn"]}
              min={enter || !value.checkIn ? minimum : next(value.checkIn)}
              max="9999-12-30"
              value={value[field]}
              onClick={(event) => {
                try {
                  event.currentTarget.showPicker?.();
                } catch {}
              }}
              onChange={(event) => {
                const date = event.target.value;
                update({
                  ...value,
                  [field]: date,
                  ...(enter && date >= value.checkOut ? { checkOut: "" } : {}),
                });
              }}
            />
          </label>
        );
      })}
    </>
  );
}

function Counter({
  n,
  set,
  max,
}: {
  n: number;
  set: (v: number) => void;
  max: number;
}) {
  return (
    <div className="counter">
      <button
        type="button"
        disabled={n <= 1}
        onClick={() => set(n - 1)}
        aria-label="Убрать гостя"
      >
        <Minus size={17} />
      </button>
      <strong>{guestLabel(n)}</strong>
      <button
        type="button"
        disabled={n >= max}
        onClick={() => set(n + 1)}
        aria-label="Добавить гостя"
      >
        <Plus size={17} />
      </button>
    </div>
  );
}

function Modal({
  close,
  children,
}: {
  close: () => void;
  children: React.ReactNode;
}) {
  const ref = useRef<HTMLDialogElement>(null);
  useEffect(() => {
    const dialog = ref.current!;
    dialog.showModal();
    return () => dialog.close();
  }, []);
  return (
    <dialog
      ref={ref}
      aria-labelledby="modal-heading"
      onCancel={(event) => {
        event.preventDefault();
        close();
      }}
      onClick={(e) => {
        if (e.target === e.currentTarget) close();
      }}
    >
      <article>
        <button
          className="dismiss"
          onClick={close}
          type="button"
          aria-label="Закрыть"
        >
          <X size={20} />
        </button>
        {children}
      </article>
    </dialog>
  );
}

function Reservation({
  stay,
  start,
  plannedNights,
  close,
  save,
}: {
  stay: Stay;
  start: Query;
  plannedNights?: number;
  close: () => void;
  save: (trip: Trip) => void;
}) {
  const [values, set] = useState({
    ...start,
    guests: Math.min(start.guests, stay.guests),
  });
  const [error, warn] = useState("");
  const [sending, busy] = useState(false);
  const [receipt, confirm] = useState<Trip>();
  const nights =
    (Date.parse(values.checkOut) - Date.parse(values.checkIn)) / 86400000;
  async function book(e: FormEvent) {
    e.preventDefault();
    if (sending || !Number.isInteger(nights) || nights < 1) return;
    busy(true);
    warn("");
    try {
      const { checkIn, checkOut, guests } = values;
      const res = await fetch("/api/bookings", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ stayId: stay.id, checkIn, checkOut, guests }),
      });
      const result = await res.json();
      if (!res.ok) {
        warn(
          res.status === 409
            ? "Эти даты уже заняты. Выберите другие."
            : result.error || "Проверьте даты и число гостей.",
        );
        return;
      }
      confirm(result.booking);
      save(result.booking);
    } catch {
      warn("Не удалось подтвердить бронь. Проверьте соединение.");
    } finally {
      busy(false);
    }
  }
  return (
    <Modal
      close={() => {
        if (!sending) close();
      }}
    >
      <img
        className="cover"
        alt={stay.title}
        src={"/stays/" + stay.id + ".jpg"}
      />
      <div className="padded">
        {receipt ? (
          <>
            <h2 id="modal-heading">
              <Check /> Дом забронирован
            </h2>
            <p>
              {stay.title} · {dateName(receipt.checkIn)} —{" "}
              {dateName(receipt.checkOut)} · {guestLabel(receipt.guests)}
            </p>
            <p>К оплате при заезде {format(receipt.total)}</p>
            <button className="primary" onClick={close}>
              Готово
            </button>
          </>
        ) : (
          <form onSubmit={book}>
            <h2 id="modal-heading">{stay.title}</h2>
            <p>
              {stay.location} · до {stay.guests} гостей
            </p>
            <fieldset disabled={sending}>
              <div className="dates">
                <Dates
                  required
                  value={values}
                  update={(v) => {
                    warn("");
                    if (
                      plannedNights &&
                      v.checkIn &&
                      !values.checkIn &&
                      !v.checkOut
                    ) {
                      const departure = new Date(
                        Date.parse(v.checkIn) + plannedNights * 86400000,
                      );
                      if (departure.getUTCFullYear() <= 9999)
                        v = {
                          ...v,
                          checkOut: departure.toISOString().slice(0, 10),
                        };
                    }
                    set(v);
                  }}
                />
              </div>
              <div className="spread">
                <b>Гости</b>
                <Counter
                  n={values.guests}
                  max={stay.guests}
                  set={(guests) => set({ ...values, guests })}
                />
              </div>
              <div className="spread">
                <span>
                  {format(stay.price)}{" "}
                  {nights > 0
                    ? "× " + count(nights, ["ночь", "ночи", "ночей"])
                    : "за ночь"}
                </span>
                {nights > 0 && <strong>{format(stay.price * nights)}</strong>}
              </div>
              {error && <p role="alert">{error}</p>}
              <button className="primary">
                {sending ? "Отправляем…" : "Забронировать"}
              </button>
              <small>Демо-бронирование без оплаты</small>
            </fieldset>
          </form>
        )}
      </div>
    </Modal>
  );
}

export default function Home() {
  const [slide, show] = useState(0);
  const [tab, go] = useState(0);
  const [query, edit] = useState(initial);
  const [applied, apply] = useState(initial);
  const [options, setOptions] = useState(stays);
  const [fav, like] = useState<string[]>([]);
  const [trips, booked] = useState<Trip[]>([]);
  const [receipts, setReceipts] = useState<Map<string, Trip>>();
  const [syncError, setSyncError] = useState(false);
  useEffect(() => {
    if (tab !== 2 || !trips.length) return;
    let active: AbortController | undefined;
    async function sync() {
      active?.abort();
      active = new AbortController();
      const { signal } = active;
      setSyncError(false);
      setReceipts(undefined);
      const result = new Map<string, Trip>();
      try {
        for (let i = 0; i < trips.length; i += 100) {
          const ids = trips.slice(i, i + 100).map(t => t.id);
          const response = await fetch("/api/trips", {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ ids }),
            signal: AbortSignal.any([signal, AbortSignal.timeout(10000)]),
          });
          if (!response.ok) throw Error();
          for (const t of (await response.json()).bookings)
            result.set(t.id, t);
        }
        if (!signal.aborted) setReceipts(result);
      } catch {
        if (!signal.aborted) setSyncError(true);
      }
    }
    void sync();
    window.addEventListener("focus", sync);
    return () => {
      active?.abort();
      window.removeEventListener("focus", sync);
    };
  }, [tab, trips]);
  const [chosen, pick] = useState<Stay>();
  const [tripPlan, planTrip] = useState<{ guests: number; nights: number }>();
  const [kind, filter] = useState("Все дома");
  const [filters, open] = useState(false);
  const [max, limit] = useState(20000);
  const [sort, order] = useState("");
  const [error, warn] = useState("");
  const [busy, working] = useState(false);
  const [searched, mark] = useState(false);
  const [popover, toggle] = useState(false);
  const [help, setHelp] = useState(false);
  const active = sort || max < 20000;
  useEffect(() => {
    const params = new URLSearchParams(location.search);
    const selected = stays.find((stay) => stay.id === params.get("stay"));
    if (selected) {
      const guests = Number(params.get("guests"));
      const nights = Number(params.get("nights"));
      if (
        Number.isInteger(guests) &&
        guests > 0 &&
        guests <= selected.guests &&
        Number.isInteger(nights) &&
        nights > 0 &&
        nights <= 365
      )
        planTrip({ guests, nights });
      pick(selected);
      history.replaceState(history.state, "", location.pathname);
    }
    like(recall<string>("liked"));
    booked(
      recall<Trip>("trips").filter(
        (t) => t && stays.some((s) => s.id === t.stayId),
      ),
    );
  }, []);
  const visible = (
    tab === 1 ? stays.filter((s) => fav.includes(s.id)) : options
  )
    .filter((s) => (kind === "Все дома" || kind === s.type) && s.price <= max)
    .sort((a, b) =>
      sort === "low"
        ? a.price - b.price
        : sort === "high"
          ? b.price - a.price
          : sort === "rating"
            ? b.rating - a.rating
            : 0,
    );
  function reset() {
    limit(20000);
    order("");
    filter("Все дома");
    warn("");
    mark(false);
    setOptions(stays);
    edit(initial);
    apply(initial);
  }
  async function search(event: FormEvent) {
    event.preventDefault();
    toggle(false);
    working(true);
    warn("");
    try {
      const params = new URLSearchParams({ guests: String(query.guests) });
      if (query.location.trim()) params.set("location", query.location.trim());
      if (query.checkIn) {
        params.set("checkIn", query.checkIn);
        params.set("checkOut", query.checkOut);
      }
      const res = await fetch("/api/stays?" + params, { cache: "no-store" });
      const result = await res.json();
      if (!res.ok) {
        warn(result.error || "Проверьте параметры поиска.");
        return;
      }
      setOptions(result.stays);
      apply(query);
      mark(true);
    } catch {
      warn("Поиск недоступен. Попробуйте ещё раз.");
    } finally {
      working(false);
    }
  }
  return (
    <main>
      <header>
        <button
          className="brand"
          onClick={() => {
            go(0);
            reset();
          }}
          aria-label="Тихо, на главную"
        >
          <svg
            width="44"
            height="42"
            viewBox="0 0 44 42"
            fill="none"
            stroke="currentColor"
            strokeWidth="3.6"
            strokeLinecap="round"
            strokeLinejoin="round"
            aria-hidden="true"
          >
            <path d="M3 32 17 7q3-5 6 0l17 28H5q-4 0-2-3Z" />
            <path d="m13 34 12-19q3-5 6 0l10 17" />
            <path d="M9 22q6-3 13 3t13 1" />
          </svg>
          тихо
        </button>
        <nav>
          {(
            [
              ["Поиск", Compass],
              ["Избранное", Heart],
              ["Мои поездки", BriefcaseBusiness],
            ] as const
          ).map(([label, Icon], i) => (
            <button
              key={i}
              className={tab === i ? "current" : ""}
              aria-pressed={tab === i}
              onClick={() => {
                go(i);
                filter("Все дома");
                toggle(false);
              }}
            >
              <Icon size={18} />
              {String(label)}
            </button>
          ))}
        </nav>
        <button
          className="avatar"
          aria-label="Как забронировать дом"
          onClick={() => setHelp(true)}
        >
          <CircleHelp size={21} />
        </button>
      </header>
      {tab === 0 && (
        <>
          <section className="hero">
            <img
              key={slide}
              alt=""
              src={"/stays/" + slides[slide][0] + ".jpg"}
              fetchPriority="high"
            />
            <div className="headline">
              <h1>{slides[slide][1]}</h1>
              <p>{slides[slide][2]}</p>
            </div>
            <div className="arrows">
              <button
                aria-label="Предыдущий слайд"
                onClick={() => show((slide + 2) % 3)}
              >
                <ArrowLeft />
              </button>
              <button
                aria-label="Следующий слайд"
                onClick={() => show((slide + 1) % 3)}
              >
                <ArrowRight />
              </button>
            </div>
          </section>
          <form className="search" onSubmit={search}>
            <label className="segment">
              <MapPin size={22} />
              <span>
                Куда
                <input
                  list="places"
                  type="search"
                  placeholder="Город или регион"
                  value={query.location}
                  onChange={(e) => edit({ ...query, location: e.target.value })}
                />
              </span>
              <datalist id="places">
                {stays.map((s) => (
                  <option key={s.id} value={s.location} />
                ))}
              </datalist>
            </label>
            <Dates value={query} update={edit} />
            <div
              className="guest"
              onBlur={(e) => {
                if (!e.currentTarget.contains(e.relatedTarget)) toggle(false);
              }}
              onKeyDown={(e) => {
                if (e.key === "Escape") toggle(false);
              }}
            >
              <button
                type="button"
                aria-expanded={popover}
                className="segment"
                onClick={() => toggle(!popover)}
              >
                <UsersRound size={22} />
                <span>
                  Гости<b>{guestLabel(query.guests)}</b>
                </span>
                <ChevronDown size={16} />
              </button>
              {popover && (
                <Counter
                  n={query.guests}
                  max={8}
                  set={(guests) => edit({ ...query, guests })}
                />
              )}
            </div>
            <button disabled={busy} className="primary">
              <Search size={20} />
              {busy ? "Ищем…" : "Найти"}
            </button>
          </form>
          {error && <p role="alert">{error}</p>}
        </>
      )}
      {tab === 2 ? (
        <>
          <h2>Мои поездки</h2>
          <p>Бронирования, сохранённые в этом браузере</p>
          {!!trips.length && !receipts && <p role="status">
            {syncError ? "Сервер недоступен. Показаны данные исходных квитанций." : "Проверяем актуальные даты…"}
          </p>}
          {!trips.length && (
            <div className="empty">
              Вы пока ничего не забронировали.
              <button onClick={() => go(0)}>Выбрать дом</button>
            </div>
          )}
          <div className="grid">
            {trips.map((original) => {
              const t = receipts?.get(original.id) ?? original;
              const stay = stays.find((s) => s.id === t.stayId)!;
              return (
                <article className="trip" key={t.id}>
                  <img alt="" src={"/stays/" + stay.id + ".jpg"} />
                  <h3>{stay.title}</h3>
                  {receipts && !receipts.has(t.id) ? <strong>Бронь больше не активна</strong> :
                    (t.checkIn !== original.checkIn || t.checkOut !== original.checkOut) &&
                      <strong>Даты изменены</strong>}
                  <p>
                    {t.checkIn} — {t.checkOut}
                  </p>
                  <p>
                    {guestLabel(t.guests)} · {format(t.total)}
                  </p>
                </article>
              );
            })}
          </div>
        </>
      ) : (
        <>
          {tab === 1 && <h2>Избранное</h2>}
          <div className="tools">
            <div className="kinds">
              {kinds.map(([name, Icon]) => (
                <button
                  aria-pressed={kind === name}
                  key={name}
                  onClick={() => filter(name)}
                >
                  <Icon size={19} />
                  {name}
                </button>
              ))}
            </div>
            <button
              className="filter"
              aria-label="Фильтры"
              aria-pressed={!!active}
              onClick={() => open(true)}
            >
              <SlidersHorizontal size={18} />
              <span>Фильтры</span>
            </button>
          </div>
          {tab === 0 && searched && (
            <div className="results" role="status">
              Найдено {visible.length}
              <button onClick={reset}>
                Сбросить поиск <X size={16} />
              </button>
            </div>
          )}
          {!visible.length && (
            <div className="empty">
              {tab === 1 && !fav.length
                ? "Нажмите на сердце рядом с понравившимся домом."
                : "Подходящих домов не нашлось."}
              <button
                onClick={() => {
                  reset();
                  go(0);
                }}
              >
                Показать все дома
              </button>
            </div>
          )}
          <div className="grid">
            {visible.map((s) => (
              <article className="card" key={s.id}>
                <button className="property" onClick={() => pick(s)}>
                  <div className="photo">
                    <img alt="" src={"/stays/" + s.id + ".jpg"} />
                  </div>
                  <div className="name">
                    <h3>{s.title}</h3>
                    <span>
                      <Star size={15} fill="currentColor" />
                      {s.rating.toFixed(2).replace(".", ",")}
                    </span>
                  </div>
                  <p>{s.location}</p>
                  <div className="price">
                    <strong>{format(s.price)}</strong> за ночь
                  </div>
                </button>
                <button
                  className="heart"
                  aria-label={
                    fav.includes(s.id) ? "Убрать из избранного" : "В избранное"
                  }
                  aria-pressed={fav.includes(s.id)}
                  onClick={() => {
                    const updated = fav.includes(s.id)
                      ? fav.filter((id) => id !== s.id)
                      : [...fav, s.id];
                    remember("liked", updated);
                    like(updated);
                  }}
                >
                  <Heart size={21} />
                </button>
              </article>
            ))}
          </div>
        </>
      )}
      {tab === 0 && (
        <a className="weekend" href="/weekend.html">
          <span>Подобрать дом по бюджету поездки</span>
          <ArrowRight size={22} />
        </a>
      )}
      <footer>
        Тихо · Демонстрационный каталог{" "}
        <a href="/host">Кабинет хозяина</a>
        <a href="/stays/credits.txt">Фотографии Unsplash</a>
      </footer>
      {help && (
        <Modal close={() => setHelp(false)}>
          <div className="padded">
            <h2 id="modal-heading">Как выбрать дом</h2>
            <p>
              Укажите направление, даты и число гостей. В поиске можно оставить
              направление пустым, чтобы увидеть все доступные дома.
            </p>
            <p>
              Нажмите на карточку, проверьте даты и итоговую стоимость.
              Подтверждение появится в разделе «Мои поездки» в этом браузере.
            </p>
            <p>
              Это демонстрационный каталог. Бронирования учебные, оплата не
              требуется.
            </p>
            <button className="primary" onClick={() => setHelp(false)}>
              Понятно
            </button>
          </div>
        </Modal>
      )}
      {chosen && (
        <Reservation
          stay={chosen}
          start={tripPlan ? { ...applied, guests: tripPlan.guests } : applied}
          plannedNights={tripPlan?.nights}
          close={() => {
            pick(undefined);
            planTrip(undefined);
          }}
          save={(trip) => {
            const updated = [trip, ...trips];
            remember("trips", updated);
            booked(updated);
            if (
              applied.checkIn &&
              applied.checkIn < trip.checkOut &&
              applied.checkOut > trip.checkIn
            )
              setOptions(options.filter((s) => s.id !== trip.stayId));
          }}
        />
      )}
      {filters && (
        <Modal close={() => open(false)}>
          <div className="padded">
            <h2 id="modal-heading">Фильтры</h2>
            <label className="setting">
              До {format(max)} за ночь
              <input
                type="range"
                min={6000}
                max={20000}
                step={100}
                value={max}
                onChange={(e) => limit(+e.target.value)}
              />
            </label>
            <label className="setting">
              Сортировка
              <select value={sort} onChange={(e) => order(e.target.value)}>
                <option value="">По умолчанию</option>
                <option value="low">Сначала дешевле</option>
                <option value="high">Сначала дороже</option>
                <option value="rating">По рейтингу</option>
              </select>
            </label>
            <div className="spread">
              <button
                onClick={() => {
                  limit(20000);
                  order("");
                }}
              >
                Сбросить
              </button>
              <button className="primary" onClick={() => open(false)}>
                Показать ({visible.length})
              </button>
            </div>
          </div>
        </Modal>
      )}
    </main>
  );
}
