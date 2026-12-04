/** Pure transforms from Guesty's shapes to stay/1's (integrations/stay-1.md §4 to §6). No I/O here. */
import { priceable } from "../../kit/src/index.ts";
import { toMinor } from "./money.ts";
import type { GuestyDay, GuestyListing, GuestyMoney, GuestyQuote } from "./guesty.ts";

const DAY_MS = 86_400_000;
export const UNIT_ID = /^[A-Za-z0-9._-]{1,64}$/;
export const DATE = /^\d{4}-\d{2}-\d{2}$/;

export const isoDay = (n: number) => new Date(n * DAY_MS).toISOString().slice(0, 10);
/** The day's number, or NaN for anything that is not a date: 2027-02-30 is read by some runtimes as 2 March. */
export const dayNo = (s: string) => {
  const n = DATE.test(s) ? Date.parse(`${s}T00:00:00Z`) / DAY_MS : NaN;
  return !Number.isNaN(n) && isoDay(n) === s ? n : NaN;
};

/** Plain text, one paragraph, no markup: BizPlug draws it as text anyway. */
const text = (v: unknown, max: number) =>
  typeof v === "string" ? v.replace(/<[^>]*>/g, " ").replace(/\s+/g, " ").trim().slice(0, max) : "";

const httpsUrl = (v: unknown) => {
  try {
    const u = new URL(String(v));
    return u.protocol === "https:" ? u.toString() : null;
  } catch {
    return null;
  }
};

/** A list from Guesty, or nothing when it is not one: one odd value in one listing must not stop the others. */
const listOf = <T>(v: T[] | undefined): T[] => (Array.isArray(v) ? v : []);

export function toUnit(l: GuestyListing) {
  const photos = listOf(l.pictures).map((p) => httpsUrl(p?.original ?? p?.large ?? p?.regular)).filter((u): u is string => !!u).slice(0, 10);
  const amenities = listOf(l.amenities).map((a) => text(a, 40)).filter(Boolean).slice(0, 40);
  const description = text(l.publicDescription?.summary, 1000);
  const sleeps = Number(l.accommodates);
  return {
    id: l._id,
    name: text(l.title, 120) || text(l.nickname, 120) || "Listing",
    max_guests: Math.max(1, Math.floor(Number.isFinite(sleeps) ? sleeps : 1)),
    ...(Number.isInteger(l.bedrooms) && l.bedrooms! >= 0 ? { bedrooms: l.bedrooms } : {}),
    ...(typeof l.bathrooms === "number" && l.bathrooms >= 0 ? { bathrooms: l.bathrooms } : {}),
    ...(description ? { description } : {}),
    ...(photos.length ? { photos } : {}),
    ...(amenities.length ? { amenities } : {}),
  };
}

/** Guesty's rule for a day being free: a multi-unit listing by its allotment, any other by its status. */
export const dayAvailable = (d: GuestyDay | undefined) => (d ? (typeof d.allotment === "number" ? d.allotment > 0 : d.status === "available") : false);

export type CalendarDay = { date: string; available: boolean; price?: number; min_nights?: number; closed_to_arrival?: boolean; closed_to_departure?: boolean };

/**
 * One entry per day from `from` to `to`, in order; a day Guesty left out is not available. Prices in minor units.
 * No day is priced in a currency whose minor unit BizPlug's runtime may count differently (stay/1 §1.1, the kit's
 * `priceable`): BizPlug shows a day as open only with a price, so such a calendar shows no open night.
 */
export function calendarDays(raw: GuestyDay[], from: string, to: string, fallbackCurrency: string) {
  const byDate = new Map(raw.filter((d) => d && typeof d.date === "string").map((d) => [d.date.slice(0, 10), d]));
  const currency = raw.find((d) => typeof d?.currency === "string")?.currency ?? fallbackCurrency;
  const priced = priceable(currency);
  const days: CalendarDay[] = [];
  for (let n = dayNo(from); n <= dayNo(to); n++) {
    const date = isoDay(n);
    const d = byDate.get(date);
    const available = dayAvailable(d);
    days.push({
      date,
      available,
      ...(priced && available && typeof d?.price === "number" && d.price >= 0 ? { price: toMinor(d.price, currency) } : {}),
      ...(d && Number.isInteger(d.minNights) && d.minNights! >= 1 ? { min_nights: d.minNights } : {}),
      ...(d?.cta ? { closed_to_arrival: true } : {}),
      ...(d?.ctd ? { closed_to_departure: true } : {}),
    });
  }
  return { currency, days };
}

/** Why the calendar forbids this stay (stay/1 §6: the quote must say unavailable), or null. */
export function stayProblem(days: Map<string, GuestyDay>, checkIn: string, checkOut: string, guests: number, maxGuests: number | undefined): string | null {
  if (maxGuests && guests > maxGuests) return "too_many_guests";
  const a = dayNo(checkIn);
  const b = dayNo(checkOut);
  for (let n = a; n < b; n++) if (!dayAvailable(days.get(isoDay(n)))) return "dates_unavailable";
  const first = days.get(checkIn);
  if (first?.cta) return "closed_to_arrival";
  if (days.get(checkOut)?.ctd) return "closed_to_departure";
  if (first?.minNights && b - a < first.minNights) return "below_minimum_stay";
  return null;
}

/** Up to three stays of the same length near the one asked, that the calendar allows. Unsigned suggestions. */
export function alternatives(days: Map<string, GuestyDay>, checkIn: string, checkOut: string, guests: number, maxGuests: number | undefined, earliest: number) {
  const nights = dayNo(checkOut) - dayNo(checkIn);
  const out: { check_in: string; check_out: string }[] = [];
  for (const shift of [1, -1, 2, -2, 3, -3, 4, -4, 5, -5, 6, -6, 7, -7]) {
    const s = dayNo(checkIn) + shift;
    if (s < earliest) continue;
    const ci = isoDay(s);
    const co = isoDay(s + nights);
    if (!stayProblem(days, ci, co, guests, maxGuests)) out.push({ check_in: ci, check_out: co });
    if (out.length === 3) break;
  }
  return out.sort((x, y) => x.check_in.localeCompare(y.check_in));
}

const moneyOf = (m: ({ money?: GuestyMoney } & GuestyMoney) | undefined): GuestyMoney | undefined => (m?.money && typeof m.money === "object" ? m.money : m);

/** The guest's total of a rate plan in minor units, its lines, and its nights. Null when Guesty gave no money. */
export function priceOf(m: GuestyMoney | undefined, days: { date?: string; price?: number }[] | undefined) {
  if (!m) return null;
  const currency = m.currency ?? m.invoiceItems?.find((i) => i.currency)?.currency;
  if (!currency || !/^[A-Z]{3}$/.test(currency)) return null;
  const items = (m.invoiceItems ?? []).filter((i) => typeof i.amount === "number");
  // The guest's invoice is the sum of its items; without items, subtotal plus taxes. [verify] on a listing with taxes.
  const total = items.length ? items.reduce((a, i) => a + toMinor(i.amount!, currency), 0) : typeof m.subTotalPrice === "number" ? toMinor(m.subTotalPrice + (m.totalTaxes ?? 0), currency) : null;
  if (total === null || total < 0) return null;
  const adjustments = items.filter((i) => i.normalType !== "AF").map((i) => ({ label: text(i.title, 60) || text(i.type, 60) || "Fee", amount: toMinor(i.amount!, currency) }));
  const af = m.nightlyRateInvoiceItems?.find((i) => i.normalType === "AF")?.nightsBreakdown;
  const nights = (af?.length ? af.map((n) => ({ date: n.date, price: n.basePrice })) : (days ?? []))
    .filter((n) => typeof n.date === "string" && typeof n.price === "number")
    .map((n) => ({ date: n.date!.slice(0, 10), nightly_rate: toMinor(n.price!, currency) }));
  return { currency, total, adjustments, breakdown: nights };
}

/** The cheapest rate plan Guesty says applies to the stay, with its price. Null when none does. */
export function pickRatePlan(q: GuestyQuote) {
  const plans = (q.rates?.ratePlans ?? [])
    .filter((p) => !p.notApplicable || !Object.values(p.notApplicable).some((v) => v === true))
    .map((p) => ({ plan: p, price: priceOf(moneyOf(p.money), p.days) }))
    .filter((x): x is { plan: (typeof x)["plan"]; price: NonNullable<(typeof x)["price"]> } => !!x.price);
  plans.sort((a, b) => a.price.total - b.price.total);
  return plans[0] ?? null;
}

/** Listing terms as VRP rules, only what Guesty states. No refund schedule: Guesty names a policy, not its rows. */
export function rulesOf(l: GuestyListing) {
  const lower = (xs: string[] | undefined) => listOf(xs).filter((x) => typeof x === "string").map((x) => x.toLowerCase());
  const pets = lower(l.amenities).some((a) => /pets? (allowed|friendly)|pet-friendly/.test(a)) ? "allowed" : lower(l.amenitiesNotIncluded).some((a) => /pets?/.test(a)) ? "not allowed" : undefined;
  const time = (v: unknown) => (typeof v === "string" && /^\d{1,2}:\d{2}$/.test(v) ? v : undefined);
  const r = { check_in_time: time(l.defaultCheckInTime), check_out_time: time(l.defaultCheckOutTime), pets };
  return Object.fromEntries(Object.entries(r).filter(([, v]) => v !== undefined));
}

/** The booking page of the business for this stay: placeholders filled, else the stay added as query parameters. */
export function bookingPage(template: string, s: { unit: string; check_in: string; check_out: string; adults: number; children: number }) {
  const values: Record<string, string> = { unit: s.unit, check_in: s.check_in, check_out: s.check_out, adults: String(s.adults), children: String(s.children), guests: String(s.adults + s.children) };
  if (/\{(unit|check_in|check_out|adults|children|guests)\}/.test(template)) return template.replace(/\{(unit|check_in|check_out|adults|children|guests)\}/g, (_, k: string) => encodeURIComponent(values[k]));
  const u = new URL(template);
  for (const [k, v] of Object.entries(values)) if (!u.searchParams.has(k)) u.searchParams.set(k, v);
  return u.toString();
}

/** The host of a saved booking page, or null when it is not https or its host has a placeholder. */
export function bookingHost(template: string): string | null {
  const m = /^https:\/\/([^/?#]+)/i.exec(template.trim());
  if (!m || /[{}@:]/.test(m[1])) return null;
  try {
    return new URL(`https://${m[1]}/`).hostname;
  } catch {
    return null;
  }
}

/** UTC, to the second, ending in Z (VRP's date-time form). */
export const isoSeconds = (ms: number) => new Date(ms).toISOString().replace(/\.\d{3}Z$/, "Z");
