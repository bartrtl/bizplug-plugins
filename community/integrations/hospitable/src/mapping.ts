/** Pure transforms from Hospitable's shapes to stay/1's (stay-contract §4 to §6). No I/O here. */
import { priceable, toContractMinor } from "./money.ts";
import type { HospitableDay, HospitableProperty } from "./hospitable.ts";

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

/** Plain text, one paragraph, HTML tags taken out: BizPlug draws it as text anyway. */
const text = (v: unknown, max: number) =>
  typeof v === "string" ? v.replace(/<\/?[a-zA-Z][^<>]*>/g, " ").replace(/\s+/g, " ").trim().slice(0, max) : "";

const httpsUrl = (v: unknown) => {
  try {
    const u = new URL(String(v));
    return u.protocol === "https:" && !u.username && !u.password ? u.toString() : null;
  } catch {
    return null;
  }
};

/** The guests a property takes, or null when Hospitable has none for it (`capacity.max` may be null). */
export const maxGuests = (p: HospitableProperty) => (Number.isInteger(p.capacity?.max) && (p.capacity!.max as number) >= 1 ? (p.capacity!.max as number) : null);

/** A property this adapter can offer: an id stay/1 accepts and a guest capacity (a unit must state `max_guests`). */
export const offerable = (p: HospitableProperty) => UNIT_ID.test(p.id) && maxGuests(p) !== null;

export function toUnit(p: HospitableProperty) {
  const photo = httpsUrl(p.picture);
  const amenities = (Array.isArray(p.amenities) ? p.amenities : []).map((a) => text(typeof a === "string" ? a.replace(/_/g, " ") : "", 40)).filter(Boolean).slice(0, 40);
  const description = text(p.summary, 1000) || text(p.description, 1000);
  const { bedrooms, bathrooms } = p.capacity ?? {};
  return {
    id: p.id,
    name: text(p.public_name, 120) || text(p.name, 120) || "Property",
    max_guests: maxGuests(p) ?? 1,
    ...(Number.isInteger(bedrooms) && (bedrooms as number) >= 0 ? { bedrooms: bedrooms as number } : {}),
    ...(typeof bathrooms === "number" && bathrooms >= 0 ? { bathrooms } : {}),
    ...(description ? { description } : {}),
    ...(photo ? { photos: [photo] } : {}),
    ...(amenities.length ? { amenities } : {}),
  };
}

/** What a stay needs to know of one day. */
export type Day = { available: boolean; minNights?: number; cta: boolean; ctd: boolean };

/** A day is free only when Hospitable says so (`status.available`); a day it left out is not. */
export const dayOf = (d: HospitableDay | undefined): Day => ({
  available: d?.status?.available === true,
  ...(Number.isInteger(d?.min_stay) && (d!.min_stay as number) >= 1 ? { minNights: d!.min_stay as number } : {}),
  cta: d?.closed_for_checkin === true,
  ctd: d?.closed_for_checkout === true,
});

export const daysByDate = (raw: HospitableDay[]) => new Map(raw.map((d) => [d.date.slice(0, 10), d] as const));

export type CalendarDay = { date: string; available: boolean; price?: number; min_nights?: number; closed_to_arrival?: boolean; closed_to_departure?: boolean };

/** The currency of a calendar: its days' own, else the property's. Null when neither is a currency code. */
export function calendarCurrency(raw: HospitableDay[], p: HospitableProperty): string | null {
  const c = raw.map((d) => d.price?.currency).find((x) => typeof x === "string" && CURRENCY.test(x)) ?? p.currency;
  return typeof c === "string" && CURRENCY.test(c) ? c : null;
}

/** One entry per day from `from` to `to`, in order. A price in another currency than the calendar's is left out. */
export function calendarDays(raw: HospitableDay[], from: string, to: string, currency: string): CalendarDay[] {
  const byDate = daysByDate(raw);
  const days: CalendarDay[] = [];
  for (let n = dayNo(from); n <= dayNo(to); n++) {
    const date = isoDay(n);
    const src = byDate.get(date);
    const d = dayOf(src);
    const price = d.available && src?.price?.currency === currency ? toContractMinor(src.price.amount, currency) : null;
    days.push({
      date,
      available: d.available,
      ...(price !== null && price > 0 ? { price } : {}),
      ...(d.minNights ? { min_nights: d.minNights } : {}),
      ...(d.cta ? { closed_to_arrival: true } : {}),
      ...(d.ctd ? { closed_to_departure: true } : {}),
    });
  }
  return days;
}

/** True when Hospitable answered for every night of the stay and for the day of departure. */
export function covered(days: Map<string, HospitableDay>, checkIn: string, checkOut: string) {
  for (let n = dayNo(checkIn); n <= dayNo(checkOut); n++) if (!days.has(isoDay(n))) return false;
  return true;
}

/** Why the calendar forbids this stay (stay/1 §5: the quote must say unavailable), or null. */
export function stayProblem(days: Map<string, HospitableDay>, checkIn: string, checkOut: string, guests: number, max: number | null): string | null {
  if (max !== null && guests > max) return "too_many_guests";
  const a = dayNo(checkIn);
  const b = dayNo(checkOut);
  for (let n = a; n < b; n++) if (!dayOf(days.get(isoDay(n))).available) return "dates_unavailable";
  const first = dayOf(days.get(checkIn));
  if (first.cta) return "closed_to_arrival";
  if (dayOf(days.get(checkOut)).ctd) return "closed_to_departure";
  if (first.minNights && b - a < first.minNights) return "below_minimum_stay";
  return null;
}

/** Up to three stays of the same length near the one asked, that the calendar allows. Unsigned suggestions. */
export function alternatives(days: Map<string, HospitableDay>, checkIn: string, checkOut: string, guests: number, max: number | null, earliest: number) {
  const nights = dayNo(checkOut) - dayNo(checkIn);
  const out: { check_in: string; check_out: string }[] = [];
  for (const shift of [1, -1, 2, -2, 3, -3, 4, -4, 5, -5, 6, -6, 7, -7]) {
    const s = dayNo(checkIn) + shift;
    if (s < earliest) continue;
    const ci = isoDay(s);
    const co = isoDay(s + nights);
    // Only a stay whose every day, the day of departure too, is in what was read: a day not read is not known free.
    if (!covered(days, ci, co)) continue;
    if (!stayProblem(days, ci, co, guests, max)) out.push({ check_in: ci, check_out: co });
    if (out.length === 3) break;
  }
  return out.sort((x, y) => x.check_in.localeCompare(y.check_in));
}

export type ParsedQuote = { quoteId: string; currency: string; bookingUrl: string | null; total: number; adjustments: { label: string; amount: number }[] };

/**
 * Hospitable's quote (Generate a quote, 200) as a price to sign, or why it cannot be one. Only the documented form is
 * read; anything else is refused rather than guessed, because the total is quoted as exact.
 *
 * The reference types each of `totals.sub_total`, `total_fees`, `total` and `total_without_taxes` as a list of
 * { label, category, amount, formatted }: a list with exactly one entry is read, and so is a single such object.
 * `sub_total`, `total_fees` and `total` must all be there, and the documented sum must hold:
 * total = sub_total + total_fees - discounts + taxes. A fee or a tax is never negative and a total is above zero.
 *
 * The fee lines are shown only when they add up to `total_fees`; the reference does not say whether the resort,
 * management and community fees that are in `sub_total` are also among them, so otherwise one "Fees" line is shown.
 */
export function parseQuote(data: unknown): { ok: true; quote: ParsedQuote } | { ok: false; reason: string } {
  const no = (reason: string) => ({ ok: false as const, reason });
  const d = data as { quote_id?: unknown; booking_url?: unknown; currency?: unknown; financials?: { taxes?: unknown; fees?: unknown; discounts?: unknown; totals?: Record<string, unknown> } } | null;
  if (!d || typeof d !== "object") return no("no quote");
  if (typeof d.quote_id !== "string" || !d.quote_id || d.quote_id.length > 200) return no("no quote id");
  if (typeof d.currency !== "string" || !CURRENCY.test(d.currency)) return no("no currency");
  const currency = d.currency;
  const f = d.financials;
  if (!f || typeof f !== "object" || !f.totals || typeof f.totals !== "object") return no("no totals");

  const amountOf = (v: unknown): number | null => {
    const one = Array.isArray(v) ? (v.length === 1 ? v[0] : null) : v;
    return one && typeof one === "object" ? toContractMinor((one as { amount?: unknown }).amount, currency) : null;
  };
  if (!priceable(currency)) return no(`${currency} amounts cannot be passed on safely`);
  const total = amountOf(f.totals.total);
  if (total === null || total <= 0) return no("no total");
  const sub = amountOf(f.totals.sub_total);
  const totalFees = amountOf(f.totals.total_fees);
  if (sub === null || totalFees === null || sub < 0 || totalFees < 0) return no("totals not in the documented form");

  const lines = (v: unknown, fallback: string, discount: boolean): { label: string; amount: number }[] | null => {
    if (v === undefined || v === null) return [];
    if (!Array.isArray(v)) return null;
    const out: { label: string; amount: number }[] = [];
    for (const item of v) {
      const amount = item && typeof item === "object" ? toContractMinor((item as { amount?: unknown }).amount, currency) : null;
      if (amount === null || (!discount && amount < 0)) return null;
      // A discount lowers the total whichever sign Hospitable writes it with (its type is "NegativeFinancial").
      out.push({ label: text((item as { label?: unknown }).label, 60) || fallback, amount: discount ? -Math.abs(amount) : amount });
    }
    return out;
  };
  const fees = lines(f.fees, "Fee", false);
  const taxes = lines(f.taxes, "Tax", false);
  const discounts = lines(f.discounts, "Discount", true);
  if (!fees || !taxes || !discounts) return no("a fee, tax or discount without a usable amount");

  const sum = (xs: { amount: number }[]) => xs.reduce((a, x) => a + x.amount, 0);
  if (sub + totalFees + sum(discounts) + sum(taxes) !== total) return no("the total is not the documented sum of its parts");
  const feeLines = sum(fees) === totalFees ? fees : totalFees > 0 ? [{ label: "Fees", amount: totalFees }] : [];
  return { ok: true, quote: { quoteId: d.quote_id, currency, bookingUrl: httpsUrl(d.booking_url), total, adjustments: [...feeLines, ...discounts, ...taxes] } };
}

/**
 * House rules as VRP rules, only what Hospitable states for the property. Pets are said only when they are not
 * allowed: the quote is asked without pets (stay/1 has none to pass on), so "pets allowed" beside a total that has
 * no pet fee in it would mislead.
 */
export function rulesOf(p: HospitableProperty) {
  const time = (v: unknown) => (typeof v === "string" && /^\d{1,2}:\d{2}$/.test(v) ? v : undefined);
  const pets = p.house_rules?.pets_allowed === false ? "not allowed" : undefined;
  const r = { check_in_time: time(p["check-in"]), check_out_time: time(p["check-out"]), pets };
  return Object.fromEntries(Object.entries(r).filter(([, v]) => v !== undefined));
}

/** UTC, to the second, ending in Z (VRP's date-time form). */
export const isoSeconds = (ms: number) => new Date(ms).toISOString().replace(/\.\d{3}Z$/, "Z");
