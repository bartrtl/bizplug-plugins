/** Pure transforms from Lodgify's shapes to stay/1's (stay-contract §4 to §6). No I/O here. */
import { codeName } from "./lodgify.ts";
import { priceable, toContractMinor } from "./money.ts";
import type { LodgifyPeriod, LodgifyProperty, LodgifyRate, LodgifyRoom, LodgifySettings } from "./lodgify.ts";

const DAY_MS = 86_400_000;
export const UNIT_ID = /^[A-Za-z0-9._-]{1,64}$/;
export const DATE = /^\d{4}-\d{2}-\d{2}$/;
export const CURRENCY = /^[A-Z]{3}$/;

export const isoDay = (n: number) => new Date(n * DAY_MS).toISOString().slice(0, 10);
/** The day number of a real calendar date, else NaN: 2027-02-30 is not a date, though Date.parse reads it as 2 March. */
export const dayNo = (s: string) => {
  const n = DATE.test(s) ? Date.parse(`${s}T00:00:00Z`) / DAY_MS : NaN;
  return !Number.isNaN(n) && isoDay(n) === s ? n : NaN;
};
/** The day a Lodgify date or date-time names (its first ten characters, as written), else NaN. */
const lodgifyDay = (v: unknown) => (typeof v === "string" ? dayNo(v.slice(0, 10)) : NaN);

/** Plain text, one paragraph, HTML tags taken out: BizPlug draws it as text anyway. */
export const text = (v: unknown, max: number) =>
  typeof v === "string" ? v.replace(/<\/?[a-zA-Z][^<>]*>/g, " ").replace(/\s+/g, " ").trim().slice(0, max) : "";

/** An https address, also from Lodgify's `//host/path` form. Null for anything else. */
const httpsUrl = (v: unknown) => {
  if (typeof v !== "string" || !v.trim()) return null;
  try {
    const u = new URL(v.trim().startsWith("//") ? `https:${v.trim()}` : v.trim());
    return u.protocol === "https:" && !u.username && !u.password ? u.toString() : null;
  } catch {
    return null;
  }
};

/** One thing a guest can book: a room type of a Lodgify property. Most rentals have one room type. */
export type Unit = {
  /** `<property id>-<room type id>`. */
  id: string;
  propertyId: number;
  roomTypeId: number;
  name: string;
  maxGuests: number;
  bedrooms?: number;
  bathrooms?: number;
  description?: string;
  photo?: string;
  /** The property's currency, when Lodgify gives a currency code. */
  currency: string | null;
  /** Only `false` is passed on (rulesOf). */
  petsAllowed: boolean | null;
};

/** The guests a room type takes, or null when Lodgify gives none ("Maximum number of people the room can host"). */
export const maxGuests = (r: LodgifyRoom) => (Number.isInteger(r.max_people) && (r.max_people as number) >= 1 ? (r.max_people as number) : null);

/** The units of one property: its room types that state how many guests they take. */
export function unitsOf(p: LodgifyProperty, rooms: LodgifyRoom[]): Unit[] {
  const several = rooms.length > 1;
  const propertyName = text(p.name, 120) || "Property";
  const out: Unit[] = [];
  for (const r of rooms) {
    const max = maxGuests(r);
    if (max === null) continue;
    const roomName = text(r.name, 120);
    const description = text(r.description, 1000) || text(p.description, 1000);
    const photo = httpsUrl(r.image_url) ?? httpsUrl(p.image_url);
    out.push({
      id: `${p.id}-${r.id}`,
      propertyId: p.id,
      roomTypeId: r.id,
      name: (several && roomName ? `${propertyName}: ${roomName}` : propertyName).slice(0, 120).trim(),
      maxGuests: max,
      ...(Number.isInteger(r.bedrooms) && (r.bedrooms as number) >= 0 ? { bedrooms: r.bedrooms as number } : {}),
      ...(typeof r.bathrooms === "number" && Number.isFinite(r.bathrooms) && r.bathrooms >= 0 ? { bathrooms: r.bathrooms } : {}),
      ...(description ? { description } : {}),
      ...(photo ? { photo } : {}),
      currency: typeof p.currency_code === "string" && CURRENCY.test(p.currency_code) ? p.currency_code : null,
      petsAllowed: typeof r.pets_allowed === "boolean" ? r.pets_allowed : null,
    });
  }
  return out;
}

export const toUnit = (u: Unit) => ({
  id: u.id,
  name: u.name,
  max_guests: u.maxGuests,
  ...(u.bedrooms !== undefined ? { bedrooms: u.bedrooms } : {}),
  ...(u.bathrooms !== undefined ? { bathrooms: u.bathrooms } : {}),
  ...(u.description ? { description: u.description } : {}),
  ...(u.photo ? { photos: [u.photo] } : {}),
});

/**
 * What Lodgify's availability says of one day.
 * - `free`: in a period Lodgify marks `is_available: true`, and in no other kind of period.
 * - `taken`: in a period Lodgify marks `is_available: false`, and not that period's last day.
 * - `edge`: the last day of such a period. Lodgify does not say whether a period's days are nights, so this day is
 *   either a taken night or the day a booking leaves (free to arrive on). The adapter cannot tell.
 * - `unknown`: in a period the adapter cannot read: `is_available` is not a boolean, its dates are not dates, or it is
 *   closed for longer than MAX_CLOSED_DAYS. Nothing is signed for such a day.
 */
export type DayState = "free" | "taken" | "edge" | "unknown";

/** A closed period longer than this is not believed as it stands (three years). */
const MAX_CLOSED_DAYS = 1100;

/**
 * Each day from `from` to `to` (day numbers, inclusive) that Lodgify answered for. A day in no period is absent: not
 * known. Where periods overlap, the worst reading wins: taken, then unknown, then edge, then free.
 */
export function daysOf(periods: LodgifyPeriod[], from: number, to: number): Map<number, DayState> {
  const days = new Map<number, DayState>();
  const rank = { free: 0, edge: 1, unknown: 2, taken: 3 } as const;
  const put = (n: number, state: DayState) => {
    const before = days.get(n);
    if (before === undefined || rank[state] > rank[before]) days.set(n, state);
  };
  for (const p of periods) {
    const a = lodgifyDay(p.period_start);
    const b = lodgifyDay(p.period_end);
    const readable = !Number.isNaN(a) && !Number.isNaN(b) && b >= a;
    if (!readable) {
      // Which days it speaks of cannot be told. A free period then simply covers nothing; any other makes every day
      // asked for unknown.
      if (p.is_available !== true) for (let n = from; n <= to; n++) put(n, "unknown");
      continue;
    }
    const believed = typeof p.is_available === "boolean" && (p.is_available || b - a <= MAX_CLOSED_DAYS);
    for (let n = Math.max(a, from); n <= Math.min(b, to); n++) put(n, !believed ? "unknown" : p.is_available === true ? "free" : n === b ? "edge" : "taken");
  }
  return days;
}

/** One stay-length tier of a nightly rate: the price for a stay of `min` to `max` nights. */
type Tier = { min: number; max: number | null; price: unknown };
export type Rates = { byDay: Map<number, Tier[]>; fallback: Tier[] };

/** The rate tiers of each date, and the default tiers for dates without their own. */
export function ratesOf(raw: LodgifyRate[]): Rates {
  const tiers = (r: LodgifyRate): Tier[] =>
    (Array.isArray(r.prices) ? r.prices : [])
      .filter((x) => x && typeof x === "object")
      .map((x) => ({ min: Number.isInteger(x.min_stay) && (x.min_stay as number) >= 1 ? (x.min_stay as number) : 1, max: Number.isInteger(x.max_stay) && (x.max_stay as number) >= 1 ? (x.max_stay as number) : null, price: x.price_per_day }))
      .sort((a, b) => a.min - b.min);
  const byDay = new Map<number, Tier[]>();
  let fallback: Tier[] = [];
  for (const r of raw) {
    const n = lodgifyDay(r.date);
    if (!Number.isNaN(n)) byDay.set(n, tiers(r));
    else if (r.is_default === true) fallback = tiers(r);
  }
  return { byDay, fallback };
}

/** The rate tiers of a day: its own when it has any, else the default ones. A dated rate without prices hides nothing. */
export function tiersOf(rates: Rates, day: number): Tier[] {
  const own = rates.byDay.get(day);
  return own?.length ? own : rates.fallback;
}

/** The shortest stay Lodgify has a rate for when arriving on this day, or null when it has no rate tiers for it. */
export function minNights(rates: Rates, day: number): number | null {
  const t = tiersOf(rates, day);
  return t.length ? t[0].min : null;
}

export type CalendarDay = { date: string; available: boolean; price?: number; min_nights?: number };

/**
 * One entry per day from `from` to `to`, in order. A day is shown free only when Lodgify marks it so; a day it left
 * out, and the last day of a period that is not available (see DayState), are shown as not available. The price is
 * the rate of the shortest stay, indicative as every calendar price is.
 */
export function calendarDays(periods: LodgifyPeriod[], rawRates: LodgifyRate[], from: string, to: string, currency: string): CalendarDay[] {
  const days = daysOf(periods, dayNo(from), dayNo(to));
  const rates = ratesOf(rawRates);
  const out: CalendarDay[] = [];
  for (let n = dayNo(from); n <= dayNo(to); n++) {
    const available = days.get(n) === "free";
    const tiers = tiersOf(rates, n);
    const price = available && tiers.length ? toContractMinor(tiers[0].price, currency) : null;
    const min = tiers.length ? tiers[0].min : null;
    out.push({ date: isoDay(n), available, ...(price !== null && price > 0 ? { price } : {}), ...(min !== null && min > 1 ? { min_nights: min } : {}) });
  }
  return out;
}

/** True when Lodgify answered, readably, for every night of the stay. */
export function covered(days: Map<number, DayState>, checkIn: string, checkOut: string) {
  for (let n = dayNo(checkIn); n < dayNo(checkOut); n++) if (!days.has(n) || days.get(n) === "unknown") return false;
  return true;
}

/**
 * What the availability says of a stay's nights: `taken` when a night is certainly taken, `unknown` when a night was
 * not answered for or not readably, `edge` when the only nights not free are last days of closed periods, `free` when
 * every night is free.
 */
export function nightsOf(days: Map<number, DayState>, checkIn: string, checkOut: string): DayState {
  let worst: DayState = "free";
  for (let n = dayNo(checkIn); n < dayNo(checkOut); n++) {
    const s = days.get(n);
    if (s === "taken") return "taken";
    if (s === "unknown" || s === undefined) worst = "unknown";
    else if (s === "edge" && worst === "free") worst = "edge";
  }
  return worst;
}

/**
 * Up to three stays of the same length near the one asked whose every night Lodgify marks free and that are not
 * shorter than the arrival day's shortest rate. Unsigned suggestions: BizPlug quotes one only after a new quote.
 */
export function alternatives(days: Map<number, DayState>, rates: Rates, checkIn: string, checkOut: string, earliest: number) {
  const nights = dayNo(checkOut) - dayNo(checkIn);
  const out: { check_in: string; check_out: string }[] = [];
  for (const shift of [1, -1, 2, -2, 3, -3, 4, -4, 5, -5, 6, -6, 7, -7]) {
    const s = dayNo(checkIn) + shift;
    if (s < earliest) continue;
    const ci = isoDay(s);
    const co = isoDay(s + nights);
    if (!covered(days, ci, co) || nightsOf(days, ci, co) !== "free") continue;
    const min = minNights(rates, s);
    if (min !== null && nights < min) continue;
    out.push({ check_in: ci, check_out: co });
    if (out.length === 3) break;
  }
  return out.sort((x, y) => x.check_in.localeCompare(y.check_in));
}

/** Lodgify's own words for a stay it will not take, as an offer's reason. Any other error name says nothing here. */
const REFUSALS: Record<string, string> = { MinStayRequired: "below_minimum_stay", MaxStayExceeded: "above_maximum_stay", PropertyNotAvailable: "dates_unavailable" };
export const refusalOf = (code: unknown): string | null => REFUSALS[codeName(code) ?? ""] ?? null;

export type ParsedQuote = { currency: string; total: number; adjustments: { label: string; amount: number }[] };
export type QuoteReading =
  | { kind: "quote"; quote: ParsedQuote }
  /** Lodgify itself says the stay cannot be booked (a warning on every rate plan). */
  | { kind: "refused"; reason: string }
  | { kind: "unreadable"; reason: string };

/**
 * Lodgify's answer to "Calculates a quote" (v1) as a price to sign, a refusal, or why it is neither. Only the
 * documented form is read; anything else is refused rather than guessed, because the total is quoted as exact.
 *
 * The answer is a list, one quote per rate plan. A quote with a warning is not usable. Exactly one usable quote is
 * read: the reference does not say which plan a guest gets when there are several, so several is `unreadable`.
 *
 * `total` is "the final total amount payable for the booking, including rent, fees, taxes, and add-ons". It is
 * signed only when the parts add up to it in one of the ways the reference leaves open: with `discount` taken off
 * `rent` or already taken off, and with or without `security_deposit`. Nothing may be negative.
 */
export function readQuote(data: unknown[]): QuoteReading {
  const no = (reason: string): QuoteReading => ({ kind: "unreadable", reason });
  const quotes = data.filter((q): q is Record<string, unknown> => Boolean(q) && typeof q === "object" && !Array.isArray(q));
  if (!quotes.length || quotes.length !== data.length) return no("no quote");
  // Warnings that are not a list are read as one warning that says nothing: the quote is not usable.
  const warningsOf = (q: Record<string, unknown>): unknown[] => (Array.isArray(q.warnings) ? q.warnings : q.warnings === undefined || q.warnings === null ? [] : [null]);
  const usable = quotes.filter((q) => warningsOf(q).length === 0);
  if (!usable.length) {
    // Refused only when every rate plan carries one of Lodgify's own "cannot be booked" warnings.
    const reasons = quotes.map((q) => warningsOf(q).map((w) => refusalOf((w as { type?: unknown } | null)?.type)).find(Boolean) ?? null);
    return reasons.every(Boolean) ? { kind: "refused", reason: reasons[0]! } : no("Lodgify's quote came with a warning");
  }
  if (usable.length > 1) return no("Lodgify quoted several rate plans and does not say which one a guest gets");
  const q = usable[0];
  if (typeof q.currency !== "string" || !CURRENCY.test(q.currency)) return no("no currency");
  const currency = q.currency;
  if (!priceable(currency)) return no(`${currency} amounts cannot be passed on safely`);
  const amount = (v: unknown, absent: number | null) => (v === undefined || v === null ? absent : toContractMinor(v, currency));
  const total = amount(q.total, null);
  if (total === null || total <= 0) return no("no total");
  const rent = amount(q.rent, null);
  const discount = amount(q.discount, 0);
  const taxes = amount(q.taxes, 0);
  const deposit = amount(q.security_deposit, 0);
  if (rent === null || discount === null || taxes === null || deposit === null || rent < 0 || taxes < 0 || deposit < 0) return no("the quote's amounts are not in the documented form");

  const lines = (v: unknown, fallback: string): { label: string; amount: number }[] | null => {
    if (v === undefined || v === null) return [];
    if (!Array.isArray(v)) return null;
    const out: { label: string; amount: number }[] = [];
    for (const item of v) {
      const value = item && typeof item === "object" ? toContractMinor((item as { value?: unknown }).value, currency) : null;
      if (value === null || value < 0) return null;
      if (value > 0) out.push({ label: text((item as { name?: unknown }).name, 60) || text((item as { type?: unknown }).type, 60) || fallback, amount: value });
    }
    return out;
  };
  const fees = lines(q.fees, "Fee");
  const addOns = lines(q.add_ons, "Add-on");
  if (!fees || !addOns) return no("a fee or add-on without a usable amount");

  const sum = (xs: { amount: number }[]) => xs.reduce((a, x) => a + x.amount, 0);
  const off = Math.abs(discount);
  const parts = rent + sum(fees) + sum(addOns) + taxes;
  // Which reading of `discount` and `security_deposit` makes the parts the total. The first that fits is shown.
  const fits = [
    { discount: off, deposit: 0 },
    { discount: 0, deposit: 0 },
    { discount: off, deposit },
    { discount: 0, deposit },
  ].find((f) => parts - f.discount + f.deposit === total);
  if (!fits) return no("the total is not the sum of the quote's parts");
  const adjustments = [
    ...fees,
    ...addOns,
    ...(fits.discount ? [{ label: "Discount", amount: -fits.discount }] : []),
    ...(taxes ? [{ label: "Taxes", amount: taxes }] : []),
    ...(fits.deposit ? [{ label: "Security deposit", amount: fits.deposit }] : []),
  ];
  return { kind: "quote", quote: { currency, total, adjustments } };
}

/**
 * VRP rules, only what Lodgify states. Check-in and check-out hours come from the rate settings (-1 is flexible and
 * is left out). Pets are said only when they are not allowed: the quote is asked without pets (stay/1 has none to
 * pass on), so "pets allowed" beside a total that has no pet fee in it would mislead.
 */
export function rulesOf(u: Unit, settings: LodgifySettings | null) {
  const hour = (v: unknown) => (Number.isInteger(v) && (v as number) >= 0 && (v as number) <= 23 ? `${String(v).padStart(2, "0")}:00` : undefined);
  const r = { check_in_time: hour(settings?.check_in_hour), check_out_time: hour(settings?.check_out_hour), pets: u.petsAllowed === false ? "not allowed" : undefined };
  return Object.fromEntries(Object.entries(r).filter(([, v]) => v !== undefined));
}

const PLACEHOLDER = /\{(unit|property_id|room_type_id|check_in|check_out|adults|children|guests)\}/g;

/** The business's booking page for one stay: its placeholders filled in. A page without placeholders is used as is. */
export function bookingPage(template: string, s: { unit: Unit; check_in: string; check_out: string; adults: number; children: number }) {
  const values: Record<string, string> = {
    unit: s.unit.id,
    property_id: String(s.unit.propertyId),
    room_type_id: String(s.unit.roomTypeId),
    check_in: s.check_in,
    check_out: s.check_out,
    adults: String(s.adults),
    children: String(s.children),
    guests: String(s.adults + s.children),
  };
  return template.replace(PLACEHOLDER, (_, k: string) => encodeURIComponent(values[k]));
}

/** The host of a saved booking page, or null when it is not https or its host is not written out. */
export function bookingHost(template: string): string | null {
  const t = template.trim();
  // A backslash or a control character is read differently by different software: refused anywhere in the address.
  if (/[\\\u0000-\u0020\u007f]/.test(t)) return null;
  const m = /^https:\/\/([^/?#]+)/i.exec(t);
  if (!m || /[{}@:%]/.test(m[1])) return null;
  try {
    const u = new URL(`https://${m[1]}/`);
    return u.hostname && u.hostname.includes(".") ? u.hostname : null;
  } catch {
    return null;
  }
}

/** UTC, to the second, ending in Z (VRP's date-time form). */
export const isoSeconds = (ms: number) => new Date(ms).toISOString().replace(/\.\d{3}Z$/, "Z");
