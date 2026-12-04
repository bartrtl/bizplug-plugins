/**
 * The stay/1 adapter for Lodgify (integrations/stay-1.md and stay-1.openapi.json in msg2ai/bizplug-plugins).
 *
 * It keeps no connection, no quote and no booking: a connection travels sealed in its own token, a quote in its
 * signed offer, a booking request in its id (../kit). The only thing remembered is that a quote already became an
 * enquiry, so one quote makes one. `createLodgify` builds a fetch-style handler; server.ts runs it on node:http.
 */
import { AdapterError, bad, cap, createKit, createStayApp, json, type AdapterModule, type Conn, type Env, type FetchLike, type Kv } from "../../kit/src/index.ts";
import { loadConfig } from "./config.ts";
import { LodgifyClient, LodgifyError, LodgifyRateLimited, type LodgifyProperty } from "./lodgify.ts";
import { isoDigits, priceable } from "./money.ts";
import { alternatives, bookingHost, bookingPage, calendarDays, covered, DATE, dayNo, daysOf, isoDay, isoSeconds, minNights, nightsOf, ratesOf, readQuote, refusalOf, rulesOf, text, toUnit, UNIT_ID, unitsOf, type Unit } from "./mapping.ts";

/**
 * A connection: what the business gave when it connected. It is sealed inside the connection token BizPlug holds
 * and kept nowhere else, so there is nothing here to store, back up or leak.
 */
export type Connection = {
  /** The business's Lodgify API key. */
  apiKey: string;
  /** The Lodgify properties this connection offers; empty is every active property of the account. */
  propertyIds: number[];
  /** The business's own booking page, with placeholders (README: Connect a business). Unset: no booking link. */
  bookingUrl?: string;
  /** The one currency this connection's rentals are in (BizPlug takes one currency per inventory). */
  currency: string;
};
type Connected = Conn<Connection>;

export type Deps = { store?: Kv; fetch?: FetchLike; now?: () => number; deadlines?: { read: number; write: number } };

const OFFER_MINUTES = 10;
/** A booking link forwards for this long after its quote, so it still answers after the 10-minute offer. */
const LINK_MS = 24 * 3600_000;
/** /v1/units answers from memory this long. */
const UNITS_TTL_MS = 5 * 60_000;
/** A quote or a calendar uses what it knows of its unit (guests, currency, name) for this long. */
const UNIT_LOOKUP_TTL_MS = 60 * 60_000;
/** /v1/status reads the account again unless it was read this recently (BizPlug asks right after connecting). */
const STATUS_TTL_MS = 60_000;
const MAX_UNITS = 50;
const MAX_CACHED = 2_000;
const MAX_CACHED_UNITS = 20_000;
const CALENDAR_DAYS = 62;
/** No stay and no calendar further ahead than this (three years), or further back than a year. */
const HORIZON_DAYS = 1100;
const PAST_DAYS = 366;
/** That a quote became an enquiry, or is becoming one, is remembered this long: far past the quote's own ten minutes. */
const MADE_MS = 24 * 3600_000;
/** After an enquiry that may or may not have reached Lodgify, the same quote may be sent again after this long. */
const RETRY_MS = 2 * 60_000;
/** Lodgify room calls made at once while listing an account's rentals. */
const ROOMS_AT_ONCE = 8;
const DAY_MS = 86_400_000;

const int = (v: unknown, min: number, max: number) => Number.isInteger(v) && (v as number) >= min && (v as number) <= max;
const settled = <T>(r: PromiseSettledResult<T>) => (r.status === "fulfilled" ? { ok: true as const, value: r.value } : { ok: false as const, error: r.reason as unknown });
/** A few of many, for a message: "501, 502, 503, 504, 505 and 12 more". */
const some = (ids: (number | string)[]) => (ids.length <= 5 ? ids.join(", ") : `${ids.slice(0, 5).join(", ")} and ${ids.length - 5} more`);

/** Three tries at a write that must not be lost. False when all failed. */
async function persisted(write: () => Promise<void>): Promise<boolean> {
  for (let i = 0; i < 3; i++) {
    try {
      await write();
      return true;
    } catch {
      await new Promise((r) => setTimeout(r, 50 * (i + 1)));
    }
  }
  return false;
}

type Listing = { list: Unit[]; leftOut: number };

export function createLodgify(env: Env, deps: Deps = {}) {
  const cfg = loadConfig(env);
  const kit = createKit<Connection>(cfg, deps);
  const { now } = kit;
  /** What /v1/units answered, per connection. */
  const listings = new Map<string, Listing & { at: number }>();
  const listing = new Map<string, Promise<Listing>>();
  /** Units looked up one at a time, by `<connection id>:<unit id>`. */
  const single = new Map<string, { at: number; unit: Unit }>();
  const lookingUp = new Map<string, Promise<Unit>>();
  const clientOf = (conn: Pick<Connection, "apiKey">) => new LodgifyClient({ api: cfg.lodgifyApi, fetch: kit.fetch }, conn.apiKey);

  /** A Lodgify refusal on a read, in stay/1's words. 403 is access that no longer covers the call; 404 a rental that is gone. */
  const upstream = (e: unknown) => {
    if (!(e instanceof LodgifyError)) return e;
    if (e.status === 403) return new AdapterError("unauthorized", "Lodgify refused this access (403): check the API key in Lodgify, or connect the account again.");
    if (e.status === 404) return new AdapterError("not_found", "Lodgify no longer has this rental.");
    return new AdapterError("upstream_unavailable", `Lodgify refused the request (${e.status}).`);
  };

  /** The properties a connection offers: the ones the business chose, else every property Lodgify marks active. */
  function chosen(all: LodgifyProperty[], propertyIds: number[]) {
    const list = propertyIds.length ? all.filter((p) => propertyIds.includes(p.id)) : all.filter((p) => p.is_active === true);
    // By name, then id, compared by code point: the same order (and the same first 50) on every machine.
    const key = (p: LodgifyProperty) => `${text(p.name, 120)}\u0000${String(p.id).padStart(12, "0")}`;
    return list.sort((a, b) => (key(a) < key(b) ? -1 : key(a) > key(b) ? 1 : 0));
  }

  /** The units of up to 50 properties: each property's room types, read a few at a time. */
  async function unitsFrom(client: LodgifyClient, properties: LodgifyProperty[]): Promise<Unit[]> {
    const picked = properties.slice(0, MAX_UNITS);
    const out: Unit[][] = [];
    for (let i = 0; i < picked.length; i += ROOMS_AT_ONCE) {
      const batch = picked.slice(i, i + ROOMS_AT_ONCE);
      // A property removed between the list and this call (404) is left out; any other refusal fails the listing.
      const roomsOf = (p: LodgifyProperty) => client.rooms(p.id).catch((e) => (e instanceof LodgifyError && e.status === 404 ? [] : Promise.reject(e)));
      out.push(...(await Promise.all(batch.map(async (p) => unitsOf(p, await roomsOf(p))))));
    }
    return out.flat().filter((u) => UNIT_ID.test(u.id));
  }

  /** A unit BizPlug can use: in a currency whose amounts can be passed on. */
  const usable = (u: Unit) => u.currency !== null && priceable(u.currency);

  function remember<K, V>(map: Map<K, V>, key: K, value: V, max: number) {
    // Oldest out first: the map never holds more than `max` entries.
    map.delete(key);
    if (map.size >= max) map.delete(map.keys().next().value!);
    map.set(key, value);
  }

  /**
   * The connection's units, from memory when they were read less than `maxAge` ago. Only units in the connection's
   * one currency are offered; `leftOut` counts the others. Calls that arrive while the account is being read wait for
   * that one reading instead of starting their own.
   */
  async function listingOf(conn: Connected, maxAge = UNITS_TTL_MS): Promise<Listing> {
    const hit = listings.get(conn.id);
    if (hit && now() - hit.at < maxAge) return hit;
    let reading = listing.get(conn.id);
    if (!reading) {
      reading = (async () => {
        const client = clientOf(conn);
        const all = await unitsFrom(client, chosen(await client.properties(), conn.propertyIds));
        const mine = all.filter((u) => u.currency === conn.currency && usable(u));
        const result = { list: mine.slice(0, MAX_UNITS), leftOut: all.length - mine.length };
        remember(listings, conn.id, { ...result, at: now() }, MAX_CACHED);
        return result;
      })().finally(() => listing.delete(conn.id));
      listing.set(conn.id, reading);
    }
    return reading;
  }

  /**
   * One unit, for a quote or a calendar. From the account's list when that was read in the last hour; else only the
   * property the unit id names is read (two Lodgify calls at once), because listing a whole account is one call per
   * property and does not fit in the time BizPlug waits. The unit must be one this connection may offer.
   */
  async function unitOf(conn: Connected, unit: unknown): Promise<Unit> {
    if (typeof unit !== "string" || !UNIT_ID.test(unit)) throw bad("unit must be a unit id from /v1/units.");
    const none = () => new AdapterError("not_found", "No such unit on this connection.");
    const ids = /^([1-9]\d{0,11})-([1-9]\d{0,11})$/.exec(unit);
    if (!ids) throw none();
    const listed = listings.get(conn.id);
    if (listed && now() - listed.at < UNIT_LOOKUP_TTL_MS) {
      const u = listed.list.find((x) => x.id === unit);
      if (!u) throw none();
      return u;
    }
    const key = `${conn.id}:${unit}`;
    const hit = single.get(key);
    if (hit && now() - hit.at < UNIT_LOOKUP_TTL_MS) return hit.unit;
    const propertyId = Number(ids[1]);
    if (conn.propertyIds.length && !conn.propertyIds.includes(propertyId)) throw none();
    let looking = lookingUp.get(key);
    if (!looking) {
      looking = (async () => {
        const client = clientOf(conn);
        const [p, rooms] = await Promise.all([client.property(propertyId), client.rooms(propertyId)]).catch((e) => Promise.reject(e instanceof LodgifyError && e.status === 404 ? none() : e));
        if (!conn.propertyIds.length && p.is_active !== true) throw none();
        const u = unitsOf(p, rooms).find((x) => x.id === unit);
        if (!u || u.currency !== conn.currency || !usable(u)) throw none();
        remember(single, key, { at: now(), unit: u }, MAX_CACHED_UNITS);
        return u;
      })().finally(() => lookingUp.delete(key));
      lookingUp.set(key, looking);
    }
    return looking;
  }

  function forget(connectionId: string) {
    listings.delete(connectionId);
    for (const k of single.keys()) if (k.startsWith(`${connectionId}:`)) single.delete(k);
  }

  /** A real date, not further from today than Lodgify could have anything to say about. */
  const dayOf = (v: unknown, name: string) => {
    if (typeof v !== "string" || !DATE.test(v) || Number.isNaN(dayNo(v))) throw bad(`${name} must be YYYY-MM-DD.`);
    const n = dayNo(v);
    const today = Math.floor(now() / DAY_MS);
    if (n > today + HORIZON_DAYS || n < today - PAST_DAYS) throw bad(`${name} is too far from today.`);
    return n;
  };

  function stayOf(body: Record<string, unknown>) {
    const { check_in, check_out, adults, children } = body;
    const ci = dayOf(check_in, "check_in");
    const co = dayOf(check_out, "check_out");
    if (co <= ci) throw bad("check_out must be after check_in.");
    if (co - ci > 365) throw bad("A stay can be at most 365 nights.");
    if (ci < Math.floor(now() / DAY_MS) - 1) throw bad("check_in has passed.");
    if (!int(adults, 1, 50)) throw bad("adults must be a whole number from 1 to 50.");
    if (!int(children, 0, 50)) throw bad("children must be a whole number from 0 to 50.");
    return { check_in: check_in as string, check_out: check_out as string, adults: adults as number, children: children as number };
  }

  /** "Lodgify: 3 rentals in EUR (2 left out: another currency or none)", never longer than the contract's 120. */
  const labelOf = (count: number, currency: string, leftOut: number, more = false) =>
    cap(`Lodgify: ${count} rental${count === 1 ? "" : "s"} in ${currency}${more ? ` (first ${MAX_UNITS} offered)` : ""}${leftOut ? ` (${leftOut} left out: another currency or none)` : ""}`, 120);
  const methodsOf = (conn: Connected) => [...(conn.bookingUrl ? ["partner_link"] : []), "host_confirms"];

  // ---------- handlers ----------

  async function status(conn: Connected) {
    const { list, leftOut } = await listingOf(conn, STATUS_TTL_MS).catch((e) => Promise.reject(upstream(e)));
    // Nothing to offer is not a working connection: BizPlug shows the label, which says why.
    if (!list.length) return json(200, { ok: false, label: cap(`Lodgify: no rental in ${conn.currency} to offer now. Check the properties in Lodgify, or connect again.`, 120), units: 0, billing: { state: "free" } });
    return json(200, { ok: true, label: labelOf(list.length, conn.currency, leftOut), units: list.length, billing: { state: "free" } });
  }

  async function units(conn: Connected) {
    const { list } = await listingOf(conn).catch((e) => Promise.reject(upstream(e)));
    return json(200, { units: list.map(toUnit) });
  }

  async function calendar(conn: Connected, url: URL) {
    const unit = url.searchParams.get("unit");
    const from = url.searchParams.get("from") ?? "";
    const to = url.searchParams.get("to") ?? "";
    const a = dayOf(from, "from");
    const b = dayOf(to, "to");
    if (b < a) throw bad("to must not be before from.");
    if (b - a + 1 > CALENDAR_DAYS) throw bad("At most 62 days.");
    try {
      const u = await unitOf(conn, unit);
      const client = clientOf(conn);
      // Both or nothing: BizPlug blocks a day that has no price, so days without the rates would only mislead.
      const [periods, rates] = await Promise.all([client.availability(u.propertyId, u.roomTypeId, from, to), client.rates(u.propertyId, u.roomTypeId, from, to)]);
      return json(200, { unit: u.id, currency: conn.currency, minor_unit: true, days: calendarDays(periods, rates, from, to, conn.currency) });
    } catch (e) {
      throw upstream(e);
    }
  }

  async function quote(conn: Connected, body: Record<string, unknown>) {
    const client = clientOf(conn);
    const s = stayOf(body);
    const u = await unitOf(conn, body.unit).catch((e) => Promise.reject(upstream(e)));
    const unit = u.id;
    const guests = s.adults + s.children;
    const generated = now();
    const checkout = methodsOf(conn);
    const baseOffer = {
      kind: "verified_stay_offer",
      protocol_version: "0.1",
      canonical_domain: kit.host,
      node_id: cfg.listingId,
      generated_at: isoSeconds(generated),
      valid_until: isoSeconds(generated + OFFER_MINUTES * 60_000),
      request: { check_in: s.check_in, check_out: s.check_out, guests, unit, adults: s.adults, children: s.children },
      property: { property_id: unit, name: u.name },
    };
    const sign = kit.offers.sign;
    const unknown = (reason: string) => json(200, { state: "unknown", reason: cap(reason, 200) });
    const unavailable = (reason: string, alt: { check_in: string; check_out: string }[] = []) =>
      json(200, {
        state: "unavailable",
        offer: sign({ ...baseOffer, availability: { available: false, reason }, booking: { checkout }, agent_permission: { may_quote_as_official_direct_offer: true } }),
        ...(alt.length ? { alternatives: alt } : {}),
      });

    // More guests than the room type hosts: Lodgify states the number, so this needs no call.
    if (guests > u.maxGuests) return unavailable("too_many_guests");

    // Everything Lodgify is asked goes out together, so the answer fits in the time BizPlug waits: the availability
    // (a week either side for nearby dates, when that fits in 62 days), the rates, the rate settings and the quote.
    const today = Math.floor(now() / DAY_MS);
    const ci = dayNo(s.check_in);
    const co = dayNo(s.check_out);
    const near = Math.min(ci, Math.max(today, ci - 7));
    const wide = co + 7 - near + 1 <= CALENDAR_DAYS;
    const first = wide ? near : ci;
    const last = wide ? co + 7 : co;
    const [ra, rr, rs, rq] = await Promise.allSettled([
      client.availability(u.propertyId, u.roomTypeId, isoDay(first), isoDay(last)),
      client.rates(u.propertyId, u.roomTypeId, isoDay(first), isoDay(last)),
      client.settings(u.propertyId),
      client.quote(u.propertyId, u.roomTypeId, s.check_in, s.check_out, s.adults, s.children),
    ]);
    const a = settled(ra);
    const r = settled(rr);
    const st = settled(rs);
    const q = settled(rq);
    // A dead API key or a rate limit on any of them is the answer, whatever the others said.
    for (const x of [a, q, r, st]) if (!x.ok && x.error instanceof AdapterError && (x.error.code === "unauthorized" || x.error instanceof LodgifyRateLimited)) throw x.error;
    if (!a.ok) throw upstream(a.error);
    const days = daysOf(a.value, first, last);
    // Nearby dates need the rates too (the shortest stay): without them none are suggested.
    const alt = () => (r.ok ? alternatives(days, ratesOf(r.value), s.check_in, s.check_out, today) : []);

    // A night Lodgify did not answer for, or not readably, is not known to be taken: the adapter cannot say.
    if (!covered(days, s.check_in, s.check_out)) return unknown("Lodgify's availability did not cover every night of this stay in a form this adapter reads.");
    const nights = nightsOf(days, s.check_in, s.check_out);
    if (nights === "taken") return unavailable("dates_unavailable", alt());

    if (!q.ok) {
      if (!(q.error instanceof LodgifyError)) throw q.error;
      // Only Lodgify's own "cannot be booked" names are read as unavailable; any other refusal says nothing.
      const reason = refusalOf(q.error.code);
      // Nearby dates of the same length are suggested only when the dates are the problem, not the length.
      if (reason) return unavailable(reason, reason === "dates_unavailable" ? alt() : []);
      return unknown(`Lodgify did not quote this stay (${q.error.status}${q.error.code ? `, ${q.error.code}` : ""}).`);
    }
    const read = readQuote(q.value);
    if (read.kind === "refused") return unavailable(read.reason, read.reason === "dates_unavailable" ? alt() : []);
    if (read.kind === "unreadable") return unknown(`Lodgify's quote could not be read: ${read.reason}.`);
    const price = read.quote;
    // Lodgify priced the stay. It is signed only when everything else Lodgify was asked agrees: free nights, rates
    // that were read and list a stay this short, and the connection's currency. Otherwise the adapter cannot say.
    if (nights !== "free") return unknown("Lodgify's availability does not say whether the first day after a booking is a night that is taken.");
    if (!r.ok) return unknown("Lodgify's rates could not be read, so the shortest stay is not known.");
    const min = minNights(ratesOf(r.value), ci);
    if (min === null) return unknown("Lodgify lists no rate for the day of arrival, so the shortest stay is not known.");
    if (co - ci < min) return unknown("Lodgify quoted a stay shorter than the shortest stay its rates list.");
    if (price.currency !== conn.currency) return unknown(`Lodgify quoted in ${price.currency}, this connection's rentals are in ${conn.currency}.`);

    // Nothing about this quote is written anywhere. Its id carries the connection it was made for, sealed, and the
    // booking link carries its own target: whichever instance is asked to book it, or to forward the guest, can.
    const target = linkTarget(conn, u, s);
    const offer = {
      ...baseOffer,
      offer_id: kit.offers.id(conn),
      availability: { available: true },
      price: { currency: price.currency, agent_total: price.total, minor_unit: true, exact: true, ...(price.adjustments.length ? { adjustments: price.adjustments } : {}) },
      rules: rulesOf(u, st.ok ? st.value : null),
      booking: { checkout, ...(target ? { direct_booking_url: kit.links.mint(conn, target, generated + LINK_MS) } : {}) },
      agent_permission: { may_quote_as_official_direct_offer: true },
    };
    return json(200, { state: "quoteable", offer: sign(offer) });
  }

  /**
   * The business's booking page for one stay, or nothing when it has none. Only ever on the host of the page the
   * business saved: an address that would lead anywhere else is not linked to.
   */
  function linkTarget(conn: Connected, u: Unit, s: { check_in: string; check_out: string; adults: number; children: number }): string | undefined {
    const saved = conn.bookingUrl ? bookingHost(conn.bookingUrl) : null;
    if (!conn.bookingUrl || !saved) return undefined;
    try {
      const target = new URL(bookingPage(conn.bookingUrl, { unit: u, ...s }));
      return target.protocol === "https:" && !target.username && !target.password && !target.port && target.hostname === saved ? target.toString() : undefined;
    } catch {
      return undefined;
    }
  }

  /** What a quote this adapter signed says, read back from the signed offer itself. */
  function quoted(offer: Record<string, unknown>) {
    const request = offer.request as { unit: string; check_in: string; check_out: string; adults: number; children: number };
    const price = offer.price as { agent_total: number; currency: string };
    const booking = offer.booking as { checkout: string[]; direct_booking_url?: string };
    const ids = /^(\d+)-(\d+)$/.exec(request.unit)!;
    return { ...request, propertyId: Number(ids[1]), roomTypeId: Number(ids[2]), total: price.agent_total, currency: price.currency, checkout: booking.checkout, link: booking.direct_booking_url, validUntil: kit.offers.validUntil(offer) };
  }

  /**
   * stay/1 §7.1. `partner_link` answers the link of a quote this adapter signed. `host_confirms` puts an enquiry in
   * the host's Lodgify inbox, once per quote, and answers the request's id; nothing is held and nothing is paid.
   */
  async function book(conn: Connected, body: Record<string, unknown>) {
    const method = body.method;
    if (method !== "partner_link" && method !== "host_confirms") throw bad("method must be partner_link or host_confirms.");
    const s = stayOf(body);
    // Throws unless the offer carries this adapter's signature and was made for this very connection.
    const read = kit.offers.read(conn, body.offer);
    const o = quoted(read.offer);
    if (!kit.offers.sameStay(read.offer, { unit: body.unit, ...s })) throw bad("The stay is not the one quoted.");
    if (!o.checkout.includes(method)) throw bad("This quote does not allow that method.");
    if (method === "partner_link") {
      if (o.validUntil <= now() || !o.link) throw bad("The quote has expired; ask for a new one.");
      return json(200, { state: "redirect", url: o.link });
    }

    const g = body.guest as Record<string, unknown> | undefined;
    const clean = (x: unknown, max: number) => (typeof x === "string" ? x.replace(/[\u0000-\u001f\u007f]/g, " ").replace(/\s+/g, " ").trim().slice(0, max) : "");
    const name = clean(g?.name, 120);
    const email = clean(g?.email, 200);
    const phone = clean(g?.phone, 40);
    if (!name) throw bad("guest.name is required.");
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) throw bad("guest.email must be an email address.");

    // The one thing this adapter remembers, under the quote's own name: "" while its enquiry is being made, then
    // the request's id. Nothing of the guest, the stay or the price.
    const made = `request:${read.key}`;
    const requested = (id: string) => json(200, { state: "requested", id });
    // The same quote asked again answers the request already made, also after the quote's ten minutes.
    const before = await kit.store.get(made);
    if (before) return requested(before);
    if (o.validUntil <= now()) throw bad("The quote has expired; ask for a new one.");
    // True for exactly one caller, on whichever instance: one quote makes one enquiry. The claim outlives the
    // quote, so a claim nobody finished (a crash, a store that stopped answering) can never become a second enquiry.
    if (!(await kit.store.add(made, "", MADE_MS))) {
      const meanwhile = await kit.store.get(made);
      if (meanwhile) return requested(meanwhile);
      throw new AdapterError("upstream_unavailable", "This request is already being sent to Lodgify; try again shortly.", 5);
    }

    const client = clientOf(conn);
    let enquiryId: number;
    let sending = false;
    try {
      // Taken since the quote? Only a night Lodgify certainly marks taken says so. Read through the day of
      // departure, so the last night is not the last day of what Lodgify answers.
      const periods = await client.availability(o.propertyId, o.roomTypeId, o.check_in, o.check_out);
      if (nightsOf(daysOf(periods, dayNo(o.check_in), dayNo(o.check_out)), o.check_in, o.check_out) === "taken") throw new AdapterError("unavailable", "The stay was taken since the quote.");
      const words = name.split(" ");
      const digits = isoDigits(o.currency);
      sending = true;
      enquiryId = await client.createEnquiry({
        arrival: o.check_in,
        departure: o.check_out,
        property_id: o.propertyId,
        room_type_id: o.roomTypeId,
        guest_breakdown: { adults: o.adults, children: o.children },
        guest: { guest_name: { first_name: words.length > 1 ? words.slice(0, -1).join(" ") : name, ...(words.length > 1 ? { last_name: words.at(-1) } : {}) }, email, ...(phone ? { phone } : {}) },
        source_text: `BizPlug plug-in: booking request. Quoted ${(o.total / 10 ** digits).toFixed(digits)} ${o.currency} for ${o.check_in} to ${o.check_out}.`,
      });
    } catch (e) {
      // Lodgify clearly made nothing when it refused the request (4xx), the key (401) or the rate (429), and when
      // the enquiry was never sent: the claim is given back. After anything else (no answer, a 5xx, an answer
      // without an id) the enquiry may exist, so this quote waits two minutes before it may be sent again.
      const nothingMade = !sending || e instanceof LodgifyError || e instanceof LodgifyRateLimited || (e instanceof AdapterError && e.code === "unauthorized");
      await (nothingMade ? kit.store.delete(made) : kit.store.set(made, "", RETRY_MS)).catch(() => undefined);
      if (e instanceof LodgifyError) {
        if (refusalOf(e.code) === "dates_unavailable") throw new AdapterError("unavailable", "The stay was taken since the quote.");
        throw upstream(e);
      }
      throw e;
    }
    // The enquiry exists. The request's id is Lodgify's own enquiry number with a tag only this adapter can make
    // for this connection: asking about it later needs no record. What is written is "this quote is done", so the
    // same quote asked again answers the same id. If even that cannot be written, the claim stays: no second enquiry.
    const id = kit.refs.mint(conn, "enquiry", [enquiryId]);
    if (!(await persisted(() => kit.store.set(made, id, MADE_MS)))) console.error(`${cfg.name}: an enquiry was made but could not be recorded`);
    return requested(id);
  }

  /** The Lodgify enquiry a request id names. Only an id this adapter made for this connection opens. */
  function enquiryOf(conn: Connected, id: string): number {
    const parts = kit.refs.open(conn, "enquiry", id);
    const enquiryId = parts ? Number(parts[0]) : NaN;
    if (!Number.isSafeInteger(enquiryId) || enquiryId <= 0) throw new AdapterError("not_found", "No such booking request on this connection.");
    return enquiryId;
  }

  /** stay/1 §7.2, GET: what the host did with the request, as Lodgify says it. */
  async function bookingState(conn: Connected, id: string) {
    const b = { id, enquiryId: enquiryOf(conn, id) };
    const client = clientOf(conn);
    const is = (v: unknown, word: string) => typeof v === "string" && v.toLowerCase() === word;
    try {
      const e = await client.enquiry(b.enquiryId);
      const upgraded = Number.isSafeInteger(e.upgraded_booking_id) && (e.upgraded_booking_id as number) > 0 ? (e.upgraded_booking_id as number) : null;
      if (upgraded !== null) {
        const made = await client.booking(upgraded);
        // A booking in the trash is not a confirmed stay, whatever its status still says.
        if (made.is_deleted === true || is(made.status, "declined")) return json(200, { state: "declined", id: b.id });
        if (is(made.status, "booked")) return json(200, { state: "confirmed", id: b.id, reservation_id: String(upgraded) });
        return json(200, { state: "requested", id: b.id });
      }
      return json(200, { state: e.is_deleted === true || is(e.status, "declined") ? "declined" : "requested", id: b.id });
    } catch (e) {
      throw upstream(e);
    }
  }

  // ---------- connecting ----------

  /** stay/1 §10, `fields`: the business's Lodgify API key, checked with Lodgify before a token is handed out. */
  async function connect(body: Record<string, unknown>) {
    const f = body.fields as Record<string, unknown> | undefined;
    if (!f || typeof f !== "object" || Array.isArray(f)) throw bad("fields is required.");
    const key = typeof f.api_key === "string" ? f.api_key.trim() : "";
    if (!key || key.length > 512 || /[^\x21-\x7e]/.test(key)) throw bad("A Lodgify API key is required.");
    const ids = typeof f.property_ids === "string" ? [...new Set(f.property_ids.split(/[\s,]+/).filter(Boolean))] : [];
    if (ids.some((x) => !/^[1-9]\d{0,11}$/.test(x)) || ids.length > MAX_UNITS) throw bad(`property_ids must be up to ${MAX_UNITS} Lodgify property ids (numbers), separated by commas.`);
    const propertyIds = ids.map(Number);
    let bookingUrl: string | undefined;
    if (typeof f.booking_url === "string" && f.booking_url.trim()) {
      bookingUrl = f.booking_url.trim();
      const saved = bookingHost(bookingUrl);
      if (bookingUrl.length > 2000 || !saved) throw bad("booking_url must be an https address whose host is written out, without placeholders.");
      let sample: URL;
      try {
        sample = new URL(bookingPage(bookingUrl, { unit: { id: "1-1", propertyId: 1, roomTypeId: 1 } as Unit, check_in: "2030-01-01", check_out: "2030-01-03", adults: 2, children: 0 }));
      } catch {
        throw bad("booking_url must be a web address.");
      }
      if (sample.protocol !== "https:" || sample.username || sample.password || sample.port || sample.hostname !== saved) throw bad("booking_url must be an https address without a port, a user name or a password.");
    }

    const client = clientOf({ apiKey: key });
    let all: Unit[];
    try {
      const properties = await client.properties();
      const missing = propertyIds.filter((x) => !properties.some((p) => p.id === x));
      if (missing.length) throw bad(`Lodgify has no property ${some(missing)} among this account's first 1,000.`);
      all = await unitsFrom(client, chosen(properties, propertyIds));
    } catch (e) {
      if (e instanceof AdapterError && e.code === "unauthorized") throw bad("Lodgify refused this API key.");
      if (e instanceof LodgifyError) throw bad(`Lodgify refused to list this account's properties (${e.status}).`);
      throw e;
    }
    const noRoom = propertyIds.filter((x) => !all.some((u) => u.propertyId === x));
    if (noRoom.length) throw bad(`These properties have no room type with a number of guests in Lodgify, so they cannot be offered: ${some(noRoom)}.`);
    // BizPlug takes one currency per plug-in and needs prices it can read: only such rentals can be offered.
    const good = all.filter(usable);
    const noMoney = propertyIds.filter((x) => !good.some((u) => u.propertyId === x));
    if (noMoney.length) throw bad(`These properties have no currency in Lodgify, or one whose amounts this adapter cannot pass on safely (see its README), so they cannot be offered: ${some(noMoney)}.`);
    if (!good.length)
      throw bad(all.length ? "None of this account's rentals has a currency whose amounts this adapter can pass on safely (see its README)." : "This Lodgify account has no active property with a room type that states its number of guests.");
    const currencies = [...new Set(good.map((u) => u.currency as string))].sort();
    if (currencies.length > 1) throw bad(`These rentals are in more than one currency (${some(currencies)}). A BizPlug plug-in takes one: give the property ids of the rentals in one currency.`);
    const currency = currencies[0];
    const label = labelOf(Math.min(good.length, MAX_UNITS), currency, all.length - good.length, good.length > MAX_UNITS);
    // The connection is the token: everything in it sealed with this adapter's key, and no copy kept. A token
    // that never reaches BizPlug is simply never used.
    const conn: Connected = { id: kit.tokens.newId(), apiKey: key, propertyIds, ...(bookingUrl ? { bookingUrl } : {}), currency };
    const connectionToken = kit.tokens.issue(conn);
    remember(listings, conn.id, { list: good.slice(0, MAX_UNITS), leftOut: all.length - good.length, at: now() }, MAX_CACHED);
    return json(200, { connection_token: connectionToken, label });
  }

  // ---------- stay/1 ----------

  /** A request in the host's inbox is not a hold: there is nothing to confirm or release. */
  const notAHold = async (conn: Connected, id: string): Promise<Response> => {
    enquiryOf(conn, id);
    throw bad("This is a request in the host's Lodgify inbox, not a hold: there is nothing to confirm or release here. The host accepts or declines it in Lodgify.");
  };

  const handle = createStayApp<Connection>(kit, {
    connect,
    disconnected: (conn) => forget(conn.id),
    status,
    units,
    calendar,
    quote,
    book,
    bookingState,
    confirm: notAHold,
    release: notAHold,
    ...(deps.deadlines ? { deadlines: deps.deadlines } : {}),
  });
  return { handle, cfg, kit };
}

/** The adapter as a server runs it, alone or beside others (../kit/src/server.ts). */
export const lodgify: AdapterModule = { id: "lodgify", create: (env, deps) => createLodgify(env, deps) };
