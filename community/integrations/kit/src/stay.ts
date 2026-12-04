/**
 * What stay/1 asks about, read and checked the same way in every adapter: a date, a stay, a calendar range, a guest,
 * a business's own web address. Each `read...` throws a 400 (`invalid_request`) that names the field, so an
 * adapter's own code starts from values it can trust.
 */
import { bad } from "./errors.ts";

export const DAY_MS = 86_400_000;
/** stay/1 §4: a unit id. */
export const UNIT_ID = /^[A-Za-z0-9._-]{1,64}$/;
/** stay/1 §5: a calendar covers at most this many days, both ends counted. */
export const CALENDAR_DAYS = 62;
/** stay/1 §4: at most this many units are answered. */
export const MAX_UNITS = 50;

/** The date of a day number: YYYY-MM-DD. */
export const isoDay = (n: number) => new Date(n * DAY_MS).toISOString().slice(0, 10);

/** The day number of a real calendar date, else NaN: 2027-02-30 is not a date, though Date.parse reads it as 2 March. */
export const dayNumber = (v: unknown): number => {
  const n = typeof v === "string" && /^\d{4}-\d{2}-\d{2}$/.test(v) ? Date.parse(`${v}T00:00:00Z`) / DAY_MS : NaN;
  return !Number.isNaN(n) && isoDay(n) === v ? n : NaN;
};

/** A date-time as stay/1 writes it: UTC to the second (2027-03-12T09:30:00Z). */
export const isoSeconds = (ms: number) => new Date(ms).toISOString().replace(/\.\d{3}Z$/, "Z");

/** One stay, as POST /v1/quote and POST /v1/book ask about it. */
export type Stay = {
  /** As sent, or "" when it was not a text: whether the connection has such a unit is the adapter's to say (404). */
  unit: string;
  check_in: string;
  check_out: string;
  adults: number;
  children: number;
  /** check_in to check_out, counted. */
  nights: number;
  /** The last night of the stay: the day before check_out. */
  last_night: string;
};

const whole = (v: unknown, min: number, max: number) => Number.isInteger(v) && (v as number) >= min && (v as number) <= max;

/**
 * The stay a quote or a booking is about: real dates, check_out after check_in and at most 365 nights later, a
 * check_in that has not passed (yesterday still counts: it may be today where the guest is), 1 to 50 adults and 0 to
 * 50 children.
 */
export function readStay(body: Record<string, unknown>, now: number = Date.now()): Stay {
  const { unit, check_in, check_out, adults, children } = body;
  const ci = dayNumber(check_in);
  const co = dayNumber(check_out);
  if (Number.isNaN(ci)) throw bad("check_in must be YYYY-MM-DD.");
  if (Number.isNaN(co)) throw bad("check_out must be YYYY-MM-DD.");
  if (co <= ci) throw bad("check_out must be after check_in.");
  if (co - ci > 365) throw bad("A stay can be at most 365 nights.");
  if (ci < Math.floor(now / DAY_MS) - 1) throw bad("check_in has passed.");
  if (!whole(adults, 1, 50)) throw bad("adults must be a whole number from 1 to 50.");
  if (!whole(children, 0, 50)) throw bad("children must be a whole number from 0 to 50.");
  return { unit: typeof unit === "string" ? unit : "", check_in: check_in as string, check_out: check_out as string, adults: adults as number, children: children as number, nights: co - ci, last_night: isoDay(co - 1) };
}

/** A calendar question: the unit and every day asked about, in order. */
export type CalendarRange = { unit: string; from: string; to: string; dates: string[] };

/** GET /v1/calendar's query: real dates, `to` not before `from`, at most 62 days with both ends counted. */
export function readCalendar(url: URL): CalendarRange {
  const from = url.searchParams.get("from");
  const to = url.searchParams.get("to");
  const a = dayNumber(from);
  const b = dayNumber(to);
  if (Number.isNaN(a)) throw bad("from must be YYYY-MM-DD.");
  if (Number.isNaN(b)) throw bad("to must be YYYY-MM-DD.");
  if (b < a) throw bad("to must not be before from.");
  if (b - a + 1 > CALENDAR_DAYS) throw bad(`At most ${CALENDAR_DAYS} days.`);
  const dates: string[] = [];
  for (let n = a; n <= b; n++) dates.push(isoDay(n));
  return { unit: url.searchParams.get("unit") ?? "", from: from as string, to: to as string, dates };
}

/** The guest of a booking: what BizPlug sends only after the guest confirmed it in the chat. */
export type Guest = { name: string; email: string; phone?: string };

/**
 * POST /v1/book's guest, as one line of plain text each and no longer than the contract sends them (name 120,
 * email 200, phone 40). A name and an email address are required.
 */
export function readGuest(body: Record<string, unknown>): Guest {
  const g = body.guest && typeof body.guest === "object" ? (body.guest as Record<string, unknown>) : {};
  const clean = (x: unknown, max: number) => (typeof x === "string" ? x.replace(/[\u0000-\u001f\u007f]/g, " ").replace(/\s+/g, " ").trim().slice(0, max) : "");
  const name = clean(g.name, 120);
  const email = clean(g.email, 200);
  const phone = clean(g.phone, 40);
  if (!name) throw bad("guest.name is required.");
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) throw bad("guest.email must be an email address.");
  return { name, email, ...(phone ? { phone } : {}) };
}

/**
 * A web address a guest may be sent to (a business's own booking page): https, a host name with a dot in it, no
 * user name, password or port, no longer than `max`. Null for anything else. A /go link is checked again the same
 * way when a guest opens it.
 */
export function publicHttps(v: unknown, max = 2000): URL | null {
  if (typeof v !== "string" || !v.trim() || v.trim().length > max || /\s/.test(v.trim())) return null;
  let u: URL;
  try {
    u = new URL(v.trim());
  } catch {
    return null;
  }
  return u.protocol === "https:" && !u.username && !u.password && !u.port && /^[a-z0-9-]+(\.[a-z0-9-]+)+$/i.test(u.hostname) && !/^[\d.]+$/.test(u.hostname) ? u : null;
}
