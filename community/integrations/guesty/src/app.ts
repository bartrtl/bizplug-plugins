/**
 * The stay/1 adapter for Guesty (integrations/stay-1.md and stay-1.openapi.json in msg2ai/bizplug-plugins).
 *
 * It keeps no connection, no quote and no booking: a connection travels sealed in its own token, a quote in its
 * signed offer, a hold or a request in its id (../kit). What it does remember is little, and sealed: Guesty's access
 * token for a client id and secret (Guesty gives a client id five a day), which booking a quote became, so one quote
 * makes one, and that a hold's payment was recorded, so it is recorded once. `createGuesty` builds a fetch-style
 * handler; server.ts runs it on node:http.
 */
import { createHash } from "node:crypto";
import { AdapterError, b64u, bad, createKit, createStayApp, json, priceable, type AdapterModule, type Conn, type Env, type FetchLike, type Kv } from "../../kit/src/index.ts";
import { loadConfig } from "./config.ts";
import { GuestyClient, GuestyError, GuestyRateLimited, GuestyTokens, NotSent, type Access, type Credentials, type GuestyDay, type GuestyListing, type TokenShelf } from "./guesty.ts";
import { fromMinor } from "./money.ts";
import { alternatives, bookingHost, bookingPage, calendarDays, DATE, dayNo, isoDay, isoSeconds, pickRatePlan, rulesOf, stayProblem, toUnit, UNIT_ID } from "./mapping.ts";

/**
 * A connection: what the business gave when it connected. It is sealed inside the connection token BizPlug holds
 * and kept nowhere else, so there is nothing here to store, back up or leak.
 */
export type Connection = {
  /** The business's Guesty Open API client id and secret. */
  clientId: string;
  clientSecret: string;
  /** The Guesty listings this connection offers; empty is every active, listed listing of the account. */
  listingIds: string[];
  /** The business's own booking page, with placeholders (README: Connect a business). Unset: no booking link. */
  bookingUrl?: string;
};
type Connected = Conn<Connection>;

export type Deps = {
  /** Absent: memory, which this adapter accepts on localhost only. */
  store?: Kv;
  fetch?: FetchLike;
  now?: () => number;
  deadlines?: { read: number; write: number };
  /** The wait while another instance renews an access token. Real time unless a test gives its own. */
  sleep?: (ms: number) => Promise<void>;
};

const OFFER_MINUTES = 10;
// Guesty's reservedUntil choices are 0.17, 0.25, 0.5, then 12 hours. stay/1 asks for a hold of at least 35 minutes
// (BizPlug's checkout page lives about 31), so the hold is 12 hours and BizPlug releases it with DELETE /v1/book/{id}
// when the payment fails or its page expires.
const HOLD_HOURS = 12;
/** A booking link forwards for this long after its quote, so it still answers after the 10-minute offer. */
const LINK_MS = 24 * 3600_000;
/** That a quote became a booking, or is becoming one, is remembered this long: far past the quote's own ten minutes. */
const MADE_MS = 24 * 3600_000;
/** After a booking that may or may not have reached Guesty, the same quote may be sent again after this long. */
const RETRY_MS = 2 * 60_000;
/** One confirm or release of a hold at a time, among every instance. A claim nobody finished ends after this long. */
const CLAIM_MS = 2 * 60_000;
/** That a payment was reported for a hold is remembered this long: the same confirm asked again records nothing twice. */
const PAID_MS = 400 * 24 * 3600_000;
const LISTINGS_TTL_MS = 5 * 60_000;
/** /v1/status reads the account again unless it was read this recently (BizPlug asks right after connecting). */
const STATUS_TTL_MS = 60_000;
const MAX_UNITS = 50;
const MAX_CACHED = 2_000;
const CHECKOUT_METHODS = ["partner_link", "bizplug_checkout", "host_confirms"] as const;
type Method = (typeof CHECKOUT_METHODS)[number];
/** Guesty's words for a reservation that stands. */
const STANDS = ["confirmed", "checked_in", "checked_out", "completed"];

/** A hold or a request, as its booking id names it. */
type Booking = { kind: "hold"; reservationId: string; total: number; currency: string; holdUntil: number } | { kind: "request"; reservationId: string };
/** What is written about a hold's payment: which payment (a hash of its reference), whether Guesty has it, and Guesty's confirmation code. */
type Paid = { payment: string; recorded: boolean; code: string };

const int = (v: unknown, min: number, max: number) => Number.isInteger(v) && (v as number) >= min && (v as number) <= max;
/** A short name for a text, for a key in the store: the text cannot be read back from it. */
const short = (text: string) => b64u(createHash("sha256").update(text).digest().subarray(0, 16));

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

function remember<K, V>(map: Map<K, V>, key: K, value: V, max: number) {
  // Oldest out first: the map never holds more than `max` entries.
  map.delete(key);
  if (map.size >= max) map.delete(map.keys().next().value!);
  map.set(key, value);
}

export function createGuesty(env: Env, deps: Deps = {}) {
  const cfg = loadConfig(env);
  const kit = createKit<Connection>(cfg, deps);
  const { now } = kit;
  // Kept in memory, every restart would ask Guesty for a new token per client id, and it gives five a day.
  if (!cfg.local && !kit.store.durable)
    throw new Error(
      "Guesty gives each client id five access tokens a day, so they must survive a restart: set STORE_URL=file:./data/adapters.db for one machine, or a redis:// or mongodb:// address for several (kit/README.md: The store)",
    );
  const listingsCache = new Map<string, { at: number; list: GuestyListing[] }>();
  /** The reads of an account's listings under way, by connection id. */
  const listing = new Map<string, Promise<GuestyListing[]>>();
  const locks = new Map<string, Promise<unknown>>();

  /** A JSON value kept sealed in the store, or null when it is not there, its time is up or it does not open. */
  async function kept<V>(key: string): Promise<V | null> {
    const text = await kit.secrets.get(key);
    if (!text) return null;
    try {
      return JSON.parse(text) as V;
    } catch {
      return null;
    }
  }
  const keep = (key: string, value: unknown, ttlMs: number) => kit.secrets.set(key, JSON.stringify(value), ttlMs);

  /**
   * Guesty's access tokens: one entry per client id and secret, whichever connection it was first asked for, since
   * Guesty counts its five a day per client id. The entry's name is a keyed name of the credentials, the same on
   * every instance, and its value is sealed for that name: a copy of the store opens nothing and says nothing about
   * a client id or a secret. Written when Guesty gives a token, by one instance at a time.
   */
  const tokenKey = (name: string) => `token:${name}`;
  const shelf: TokenShelf = {
    async read(name) {
      const a = await kept<Access>(tokenKey(name));
      return a && typeof a.token === "string" && a.token && Number.isFinite(a.expiresAt) && Number.isFinite(a.at) ? a : null;
    },
    write: (name, access, ttlMs) => keep(tokenKey(name), access, ttlMs),
    claim: (name, ms) => kit.store.add(`renewing:${name}`, "1", ms),
    release: (name) => kit.store.delete(`renewing:${name}`),
    // Asked of the store now, not from this process's memory of a minute ago: one of the day's five tokens is
    // about to be spent.
    removed: (connectionId) => kit.revoked(connectionId, { fresh: true }),
  };
  const tokens = new GuestyTokens({ tokenUrl: cfg.guestyTokenUrl, fetch: kit.fetch, now, shelf, name: cfg.name, ...(deps.sleep ? { sleep: deps.sleep } : {}) });
  /** Whose access token a connection calls Guesty with: the one of its client id and secret. */
  const credentialsOf = (conn: Connected): Credentials => ({ id: conn.id, name: kit.secrets.name(conn.clientId, conn.clientSecret), clientId: conn.clientId, clientSecret: conn.clientSecret });
  const clientOf = (conn: Connected) => {
    const credentials = credentialsOf(conn);
    return new GuestyClient({ api: cfg.guestyApi, fetch: kit.fetch }, (refused) => tokens.token(credentials, refused), conn.listingIds);
  };

  /** One at a time per hold in this process, so a doubled confirm confirms once without asking the store twice. */
  async function locked<T>(key: string, fn: () => Promise<T>): Promise<T> {
    while (locks.has(key)) await locks.get(key)!.catch(() => undefined);
    const p = fn();
    locks.set(key, p);
    try {
      return await p;
    } finally {
      locks.delete(key);
    }
  }

  /** By name, then id, in one fixed locale: the same order, and the same first 50, on every instance. */
  const nameOf = (l: GuestyListing) => (typeof l.title === "string" ? l.title : typeof l.nickname === "string" ? l.nickname : "");
  const sorted = (list: GuestyListing[]) => list.sort((a, b) => nameOf(a).localeCompare(nameOf(b), "en") || (a._id < b._id ? -1 : a._id > b._id ? 1 : 0));

  async function listingsOf(conn: Connected, client: GuestyClient, maxAge = LISTINGS_TTL_MS): Promise<GuestyListing[]> {
    const hit = listingsCache.get(conn.id);
    if (hit && now() - hit.at < maxAge) return hit.list;
    // One read of the account at a time per connection, however many calls wait for it.
    let reading = listing.get(conn.id);
    if (!reading) {
      reading = client
        .listings()
        .then((raw) => {
          const list = sorted(raw);
          remember(listingsCache, conn.id, { at: now(), list }, MAX_CACHED);
          return list;
        })
        .finally(() => listing.delete(conn.id));
      listing.set(conn.id, reading);
    }
    return reading;
  }

  async function listingOf(conn: Connected, client: GuestyClient, unit: unknown): Promise<GuestyListing> {
    if (typeof unit !== "string" || !UNIT_ID.test(unit)) throw bad("unit must be a unit id from /v1/units.");
    const l = (await listingsOf(conn, client)).find((x) => x._id === unit);
    if (!l) throw new AdapterError("not_found", "No such unit on this connection.");
    return l;
  }

  /** A Guesty refusal that stay/1 has no word for: the adapter cannot say. */
  const unknownFrom = (e: unknown) => {
    if (e instanceof GuestyError) return new AdapterError("upstream_unavailable", `Guesty refused the request (${e.status}).`);
    return e;
  };

  function stayOf(body: Record<string, unknown>) {
    const { check_in, check_out, adults, children } = body;
    if (typeof check_in !== "string" || !DATE.test(check_in) || Number.isNaN(dayNo(check_in))) throw bad("check_in must be YYYY-MM-DD.");
    if (typeof check_out !== "string" || !DATE.test(check_out) || Number.isNaN(dayNo(check_out))) throw bad("check_out must be YYYY-MM-DD.");
    if (dayNo(check_out) <= dayNo(check_in)) throw bad("check_out must be after check_in.");
    if (dayNo(check_out) - dayNo(check_in) > 365) throw bad("A stay can be at most 365 nights.");
    if (dayNo(check_in) < Math.floor(now() / 86_400_000) - 1) throw bad("check_in has passed.");
    if (!int(adults, 1, 50)) throw bad("adults must be a whole number from 1 to 50.");
    if (!int(children, 0, 50)) throw bad("children must be a whole number from 0 to 50.");
    return { check_in, check_out, adults: adults as number, children: children as number };
  }

  const labelOf = (count: number) => `Guesty: ${count} listing${count === 1 ? "" : "s"}${count > MAX_UNITS ? ` (first ${MAX_UNITS} offered)` : ""}`;

  // ---------- handlers ----------

  async function status(conn: Connected) {
    const list = await listingsOf(conn, clientOf(conn), STATUS_TTL_MS).catch((e) => Promise.reject(unknownFrom(e)));
    return json(200, { ok: true, label: labelOf(list.length), units: Math.min(list.length, MAX_UNITS), billing: { state: "free" } });
  }

  async function units(conn: Connected) {
    const list = await listingsOf(conn, clientOf(conn)).catch((e) => Promise.reject(unknownFrom(e)));
    return json(200, { units: list.slice(0, MAX_UNITS).map(toUnit) });
  }

  async function calendar(conn: Connected, url: URL) {
    const unit = url.searchParams.get("unit");
    const from = url.searchParams.get("from") ?? "";
    const to = url.searchParams.get("to") ?? "";
    if (!DATE.test(from) || !DATE.test(to) || Number.isNaN(dayNo(from)) || Number.isNaN(dayNo(to))) throw bad("from and to must be YYYY-MM-DD.");
    if (dayNo(to) < dayNo(from)) throw bad("to must not be before from.");
    if (dayNo(to) - dayNo(from) + 1 > 62) throw bad("At most 62 days.");
    const client = clientOf(conn);
    try {
      const l = await listingOf(conn, client, unit);
      const raw = await client.calendar(l._id, from, to);
      const c = calendarDays(raw, from, to, l.prices?.currency ?? "USD");
      return json(200, { unit: l._id, currency: c.currency, minor_unit: true, days: c.days });
    } catch (e) {
      throw unknownFrom(e);
    }
  }

  /**
   * The business's booking page for one stay, or nothing when it has none. Only ever on the host of the page the
   * business saved: an address that would lead anywhere else is not linked to.
   */
  function linkTarget(conn: Connected, unit: string, s: { check_in: string; check_out: string; adults: number; children: number }): string | undefined {
    const saved = conn.bookingUrl ? bookingHost(conn.bookingUrl) : null;
    if (!conn.bookingUrl || !saved) return undefined;
    try {
      const target = new URL(bookingPage(conn.bookingUrl, { unit, ...s }));
      return target.protocol === "https:" && !target.username && !target.password && !target.port && target.hostname === saved ? target.toString() : undefined;
    } catch {
      return undefined;
    }
  }

  async function quote(conn: Connected, body: Record<string, unknown>) {
    const client = clientOf(conn);
    const s = stayOf(body);
    const l = await listingOf(conn, client, body.unit).catch((e) => Promise.reject(unknownFrom(e)));
    const unit = l._id;
    const guests = s.adults + s.children;
    const generated = now();
    const base = {
      kind: "verified_stay_offer",
      protocol_version: "0.1",
      canonical_domain: kit.host,
      node_id: cfg.listingId,
      generated_at: isoSeconds(generated),
      valid_until: isoSeconds(generated + OFFER_MINUTES * 60_000),
      request: { check_in: s.check_in, check_out: s.check_out, guests, unit, adults: s.adults, children: s.children },
      property: { property_id: unit, name: toUnit(l).name },
    };
    const target = linkTarget(conn, unit, s);
    const checkout: Method[] = [...(target ? (["partner_link"] as const) : []), "bizplug_checkout", "host_confirms"];
    const sign = kit.offers.sign;

    // The calendar first: min nights, closed to arrival or departure and booked nights make the stay unavailable
    // (BizPlug treats them as advisory, so the quote must say so), and it gives nearby dates to suggest.
    // Read from a week before the arrival, never before today, and always from the day of arrival itself: that day
    // may be yesterday in UTC for a home west of it.
    const today = Math.floor(now() / 86_400_000);
    const from = Math.min(dayNo(s.check_in), Math.max(today, dayNo(s.check_in) - 7));
    const to = Math.max(dayNo(s.check_out), Math.min(dayNo(s.check_out) + 7, from + 61));
    let days: Map<string, GuestyDay>;
    try {
      const raw = dayNo(s.check_out) - from + 1 <= 62 ? await client.calendar(unit, isoDay(from), isoDay(to)) : await client.calendar(unit, s.check_in, s.check_out);
      days = new Map(raw.filter((d) => typeof d?.date === "string").map((d) => [d.date.slice(0, 10), d]));
    } catch (e) {
      throw unknownFrom(e);
    }
    const unavailable = (reason: string) =>
      json(200, {
        state: "unavailable",
        offer: sign({ ...base, availability: { available: false, reason }, booking: { checkout }, agent_permission: { may_quote_as_official_direct_offer: true } }),
        alternatives: alternatives(days, s.check_in, s.check_out, guests, l.accommodates, today),
      });
    const problem = stayProblem(days, s.check_in, s.check_out, guests, l.accommodates);
    if (problem) return unavailable(problem);

    let q;
    try {
      q = await client.quote(unit, s.check_in, s.check_out, s.adults, s.children);
    } catch (e) {
      if (e instanceof GuestyError && e.status >= 400 && e.status < 500) return json(200, { state: "unknown", reason: "Guesty declined to quote this stay." });
      throw e;
    }
    const pick = pickRatePlan(q);
    if (!pick) return unavailable("no_rate_plan_applies");
    // The calendar's prices and the quote must be in one currency: the listing's. Never a total in another one.
    const calendarCurrency = [...days.values()].find((d) => typeof d.currency === "string")?.currency ?? l.prices?.currency;
    if (calendarCurrency && pick.price.currency !== calendarCurrency) return json(200, { state: "unknown", reason: `Guesty quoted in ${pick.price.currency}, the calendar is in ${calendarCurrency}.` });
    // stay/1 §1.1: the minor unit of a few currencies is not the same in every runtime, and BizPlug charges a signed
    // total with its own runtime's digits. No total is signed in one of them.
    if (!priceable(pick.price.currency)) return json(200, { state: "unknown", reason: `A price in ${pick.price.currency} cannot be passed on safely.` });

    // Nothing about this quote is written anywhere. Its id carries, sealed, the connection it was made for and
    // Guesty's own quote and rate plan, and the booking link carries its own target: whichever instance is asked to
    // book it, or to forward the guest, can.
    const offer = {
      ...base,
      offer_id: kit.offers.id(conn, [q._id, pick.plan.ratePlan?._id ?? null]),
      availability: { available: true },
      price: { currency: pick.price.currency, agent_total: pick.price.total, public_total: pick.price.total, minor_unit: true, exact: true, breakdown: pick.price.breakdown, adjustments: pick.price.adjustments },
      rules: rulesOf(l),
      booking: { checkout, ...(target ? { direct_booking_url: kit.links.mint(conn, target, generated + LINK_MS) } : {}) },
      agent_permission: { may_quote_as_official_direct_offer: true },
    };
    return json(200, { state: "quoteable", offer: sign(offer) });
  }

  /** What a quote this adapter signed says, read back from the signed offer and from what its id kept. */
  function quoted(read: { offer: Record<string, unknown>; kept: unknown }) {
    const price = read.offer.price as { agent_total: number; currency: string };
    const booking = read.offer.booking as { checkout: string[]; direct_booking_url?: string };
    const [quoteId, ratePlanId] = Array.isArray(read.kept) ? (read.kept as unknown[]) : [];
    return {
      quoteId: typeof quoteId === "string" ? quoteId : "",
      ratePlanId: typeof ratePlanId === "string" ? ratePlanId : undefined,
      total: price.agent_total,
      currency: price.currency,
      checkout: booking.checkout,
      link: booking.direct_booking_url,
      validUntil: kit.offers.validUntil(read.offer),
    };
  }

  /** The Guesty reservation a booking id names. Only an id this adapter made for this connection opens. */
  function bookingOf(conn: Connected, id: string): Booking {
    const hold = kit.refs.open(conn, "hold", id);
    if (hold?.length === 4) {
      const b = { kind: "hold" as const, reservationId: hold[0], total: Number(hold[1]), currency: hold[2], holdUntil: Number(hold[3]) * 1000 };
      if (b.reservationId && Number.isSafeInteger(b.total) && b.total >= 0 && Number.isSafeInteger(b.holdUntil)) return b;
    }
    const request = kit.refs.open(conn, "request", id);
    if (request?.length === 1 && request[0]) return { kind: "request", reservationId: request[0] };
    throw new AdapterError("not_found", "No such booking on this connection.");
  }

  /** The name, in the store, of what is remembered about one hold: the same whichever key made the booking id. */
  const holdKey = (conn: Connected, reservationId: string) => short(`${conn.id}\u001f${reservationId}`);

  /**
   * stay/1 §7.1. `partner_link` answers the link of a quote this adapter signed. `bizplug_checkout` holds the stay
   * in Guesty for 12 hours and `host_confirms` puts an inquiry in the host's Guesty, each once per quote.
   */
  async function book(conn: Connected, body: Record<string, unknown>) {
    const method = body.method as Method;
    if (!CHECKOUT_METHODS.includes(method)) throw bad(`method must be one of ${CHECKOUT_METHODS.join(", ")}.`);
    const s = stayOf(body);
    // Throws unless the offer carries this adapter's signature and was made for this very connection.
    const read = kit.offers.read(conn, body.offer);
    const o = quoted(read);
    if (!kit.offers.sameStay(read.offer, { unit: body.unit, ...s })) throw bad("The stay is not the one quoted.");
    if (!o.checkout.includes(method)) throw bad("This quote does not allow that method.");
    if (method === "partner_link") {
      if (o.validUntil <= now() || !o.link) throw bad("The quote has expired; ask for a new one.");
      return json(200, { state: "redirect", url: o.link });
    }

    const g = body.guest as Record<string, unknown> | undefined;
    const name = typeof g?.name === "string" ? g.name.trim().slice(0, 120) : "";
    const email = typeof g?.email === "string" ? g.email.trim().slice(0, 200) : "";
    const phone = typeof g?.phone === "string" ? g.phone.trim().slice(0, 40) : "";
    if (!name) throw bad("guest.name is required.");
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) throw bad("guest.email must be an email address.");
    const [first, ...rest] = name.split(/\s+/);
    const guest = { firstName: first, lastName: rest.join(" ") || "-", email, phones: phone ? [phone] : [] }; // [verify] Guesty requires phones and lastName

    // The one thing remembered about a booking, under the quote's own name: "" while it is being made, then its
    // id, sealed. Nothing of the guest, the stay or the price can be read from the store.
    const made = `made:${read.key}`;
    const kind = method === "bizplug_checkout" ? "hold" : "request";
    /** The answer for a booking id. A hold's end is read from the id itself. */
    const answer = (id: string) => {
      const b = bookingOf(conn, id);
      if (b.kind !== kind) throw bad("This quote already became a booking by the other method; ask for a new quote.");
      return json(200, b.kind === "hold" ? { state: "held", id, hold_until: isoSeconds(b.holdUntil) } : { state: "requested", id });
    };
    // The same quote asked again answers the booking already made, also after the quote's ten minutes.
    const before = await kit.secrets.get(made);
    if (before) return answer(before);
    if (o.validUntil <= now()) throw bad("The quote has expired; ask for a new one.");
    // True for exactly one caller, on whichever instance: one quote makes one hold or request. The claim outlives
    // the quote, so a claim nobody finished (a crash, a store that stopped answering) can never become a second one.
    if (!(await kit.store.add(made, "", MADE_MS))) {
      const meanwhile = await kit.secrets.get(made);
      if (meanwhile) return answer(meanwhile);
      throw new AdapterError("upstream_unavailable", "This booking is already being sent to Guesty; try again shortly.", 5);
    }

    const client = clientOf(conn);
    // Counted from before Guesty is asked, so the hold never ends later here than it does in Guesty.
    const until = Math.floor(now() / 1000) + HOLD_HOURS * 3600;
    let r;
    try {
      r = await client.reserve({ quoteId: o.quoteId, ratePlanId: o.ratePlanId, status: kind === "hold" ? "reserved" : "inquiry", reservedUntil: HOLD_HOURS, guest });
    } catch (e) {
      // Guesty clearly made nothing when it refused the request (4xx), the rate (429) or the access (401), and when
      // nothing was sent: the claim is given back. After anything else (no answer, a 5xx, an answer without an id)
      // a reservation may exist, so this quote waits two minutes before it may be sent again.
      const refusedIt = e instanceof GuestyError && e.status >= 400 && e.status < 500;
      const nothingMade = refusedIt || e instanceof GuestyRateLimited || e instanceof NotSent || (e instanceof AdapterError && e.code === "unauthorized");
      await (nothingMade ? kit.store.delete(made) : kit.store.set(made, "", RETRY_MS)).catch(() => undefined);
      if (refusedIt) {
        const stay = read.offer.request as { unit: string; check_in: string; check_out: string; adults: number; children: number };
        // Taken since the quote? Ask the calendar before saying so.
        const raw = await client.calendar(stay.unit, stay.check_in, isoDay(dayNo(stay.check_out) - 1)).catch(() => null);
        const days = new Map((raw ?? []).map((d) => [d.date?.slice(0, 10), d]));
        if (raw && stayProblem(days, stay.check_in, stay.check_out, stay.adults + stay.children, undefined)) throw new AdapterError("unavailable", "The stay was taken since the quote.");
        throw new AdapterError("upstream_unavailable", `Guesty refused the booking (${(e as GuestyError).status}).`);
      }
      throw e;
    }
    // The reservation exists. Its booking id is Guesty's own reservation id with a tag only this adapter can make
    // for this connection; a hold's id also carries the signed total and the hold's end, so confirming it and asking
    // about it need no record. What is written is "this quote is done", so the same quote asked again answers the
    // same id. If even that cannot be written, the claim stays: no second reservation.
    const id = kind === "hold" ? kit.refs.mint(conn, "hold", [r.reservationId, o.total, o.currency, until]) : kit.refs.mint(conn, "request", [r.reservationId]);
    if (!(await persisted(() => kit.secrets.set(made, id, MADE_MS)))) console.error(`${cfg.name}: a reservation was made but could not be recorded`);
    return answer(id);
  }

  /** Guesty's status as stay/1's, for a hold or for a request. */
  const stateOf = (b: Booking, guestyStatus: string | undefined) => {
    const st = (guestyStatus ?? "").toLowerCase();
    if (STANDS.includes(st)) return "confirmed";
    if (b.kind === "hold") return st === "reserved" && b.holdUntil > now() ? "held" : "released";
    if (st === "inquiry" || st === "awaiting_payment" || st === "reserved") return "requested";
    return "declined";
  };

  /** Guesty's confirmation code for a reservation, or its id when Guesty gave none. */
  const codeOf = (r: { confirmationCode?: string } | null, b: Booking) => (typeof r?.confirmationCode === "string" && r.confirmationCode ? r.confirmationCode.slice(0, 128) : b.reservationId);

  /** stay/1 §7.2, GET: what became of a hold or a request, as Guesty says it now. */
  async function bookingState(conn: Connected, id: string) {
    const b = bookingOf(conn, id);
    const r = await clientOf(conn)
      .reservation(b.reservationId)
      .catch((e) => Promise.reject(unknownFrom(e)));
    const state = stateOf(b, r?.status);
    return json(200, { state, ...(state === "confirmed" ? { reservation_id: codeOf(r, b) } : {}), ...(state === "held" && b.kind === "hold" ? { hold_until: isoSeconds(b.holdUntil) } : {}) });
  }

  /**
   * stay/1 §7.2, confirm: the hold becomes a confirmed reservation in Guesty and BizPlug's payment is recorded on
   * it, once. Among every instance one confirms at a time (a claim in the store), and what is written about the
   * payment makes the same call asked again answer the same confirmation without touching Guesty. The amount is
   * checked against the total inside the hold's own id, which this adapter put there from the offer it signed.
   *
   * Guesty's payment record takes no key that would make a repeat harmless. A record whose answer never arrived is
   * made again when BizPlug asks again; its note names the payment, so the host can see it is the same one.
   */
  async function confirm(conn: Connected, id: string, body: Record<string, unknown>) {
    const p = body.payment as Record<string, unknown> | undefined;
    if (!p || !["stripe", "checkout-com", "dibsy"].includes(p.provider as string) || typeof p.reference !== "string" || !p.reference || p.reference.length > 128 || !int(p.amount, 0, Number.MAX_SAFE_INTEGER) || typeof p.currency !== "string")
      throw bad("payment needs provider, reference, amount (minor units) and currency.");
    const b = bookingOf(conn, id);
    if (b.kind !== "hold") throw bad("Only a hold made for BizPlug's checkout is confirmed.");
    if (p.amount !== b.total || p.currency !== b.currency) throw bad("The payment is not the quoted total.");
    const key = holdKey(conn, b.reservationId);
    const payment = short(p.reference);
    const note = `Paid in BizPlug checkout (${p.provider} ${p.reference}).`;
    return locked(key, async () => {
      const paidKey = `paid:${key}`;
      const busyKey = `busy:${key}`;
      const done = (code: string) => json(200, { state: "confirmed", reservation_id: code });
      /** What an earlier confirm wrote. A hold belongs to the first payment reported for it. */
      const earlier = async () => {
        const paid = await kept<Paid>(paidKey);
        if (paid && paid.payment !== payment) throw bad("This booking was confirmed with another payment.");
        return paid;
      };
      let paid = await earlier();
      if (paid?.recorded) return done(paid.code);
      if (!(await kit.store.add(busyKey, "confirm", CLAIM_MS))) {
        // Another instance is at it. It may just have finished.
        paid = await earlier();
        if (paid?.recorded) return done(paid.code);
        const by = await kit.store.get(busyKey);
        throw new AdapterError("upstream_unavailable", by === "release" ? "This hold is being released; ask again in a few seconds." : "This payment is being confirmed; ask again in a few seconds.", 5);
      }
      let written = true;
      try {
        paid = await earlier();
        if (paid?.recorded) return done(paid.code);
        const client = clientOf(conn);
        const r = await client.reservation(b.reservationId);
        const st = (r?.status ?? "").toLowerCase();
        if (st !== "confirmed" && st !== "reserved") {
          // Nothing to confirm any more. The hold is free to be asked about and released like any other.
          if (paid) await kit.store.delete(paidKey).catch(() => undefined);
          throw new AdapterError("unavailable", "The hold had expired or was released before the payment.");
        }
        const code = paid?.code ?? codeOf(r, b);
        // Written before Guesty is changed: from here on the hold belongs to this payment and is not released.
        if (!paid) await keep(paidKey, { payment, recorded: false, code } satisfies Paid, PAID_MS);
        if (st === "reserved") await client.setStatus(b.reservationId, "confirmed");
        await client.recordPayment(b.reservationId, fromMinor(b.total, b.currency), note);
        written = await persisted(() => keep(paidKey, { payment, recorded: true, code } satisfies Paid, PAID_MS));
        if (!written) console.error(`${cfg.name}: a payment was recorded in Guesty but that could not be written to the store`);
        return done(code);
      } catch (e) {
        throw unknownFrom(e);
      } finally {
        // The claim is given back, except when Guesty has the payment and the store does not know: then it ends by
        // itself, so nobody records the payment again in the next two minutes.
        if (written) await kit.store.delete(busyKey).catch(() => undefined);
      }
    });
  }

  /** stay/1 §7.2, DELETE: an unpaid hold is cancelled in Guesty. A hold a payment was reported for is not. */
  async function release(conn: Connected, id: string) {
    const b = bookingOf(conn, id);
    if (b.kind !== "hold") throw bad("Only a hold made for BizPlug's checkout is released.");
    const key = holdKey(conn, b.reservationId);
    return locked(key, async () => {
      const paidKey = `paid:${key}`;
      const busyKey = `busy:${key}`;
      const refuseWhenPaid = async () => {
        const paid = await kept<Paid>(paidKey);
        if (paid) throw bad(paid.recorded ? "This booking is confirmed and paid; cancel it in Guesty." : "This hold is being confirmed with a payment.");
      };
      await refuseWhenPaid();
      if (!(await kit.store.add(busyKey, "release", CLAIM_MS))) {
        if ((await kit.store.get(busyKey)) === "confirm") throw bad("This hold is being confirmed with a payment.");
        throw new AdapterError("upstream_unavailable", "This hold is being released; ask again in a few seconds.", 5);
      }
      try {
        // Again, now that no confirm can start: a payment may have been reported a moment ago.
        await refuseWhenPaid();
        const client = clientOf(conn);
        const r = await client.reservation(b.reservationId);
        const st = (r?.status ?? "").toLowerCase();
        // Confirmed by the host's own hand in Guesty: not a hold any more, and not this adapter's to cancel.
        if (STANDS.includes(st)) throw bad("Guesty has this booking as confirmed; cancel it in Guesty.");
        if (st === "reserved") await client.setStatus(b.reservationId, "canceled", { canceledBy: "GUEST", cancellationReason: "Payment not completed in BizPlug checkout" });
        return json(200, { state: "released" });
      } catch (e) {
        throw unknownFrom(e);
      } finally {
        await kit.store.delete(busyKey).catch(() => undefined);
      }
    });
  }

  // ---------- connecting ----------

  /** stay/1 §10, `fields`: the business's Guesty client id and secret, checked with Guesty before a token is handed out. */
  async function connect(body: Record<string, unknown>) {
    const f = body.fields as Record<string, unknown> | undefined;
    if (!f || typeof f !== "object" || Array.isArray(f)) throw bad("fields is required.");
    const clientId = typeof f.client_id === "string" ? f.client_id.trim() : "";
    const clientSecret = typeof f.client_secret === "string" ? f.client_secret.trim() : "";
    if (!clientId || !clientSecret || clientId.length > 200 || clientSecret.length > 500) throw bad("Guesty client id and client secret are required.");
    const listingIds = typeof f.listing_ids === "string" ? [...new Set(f.listing_ids.split(/[\s,]+/).filter(Boolean))] : [];
    if (listingIds.some((x) => !/^[a-f0-9]{24}$/i.test(x)) || listingIds.length > MAX_UNITS) throw bad(`listing_ids must be up to ${MAX_UNITS} Guesty listing ids, separated by commas.`);
    let bookingUrl: string | undefined;
    if (typeof f.booking_url === "string" && f.booking_url.trim()) {
      bookingUrl = f.booking_url.trim();
      let sample: URL;
      try {
        sample = new URL(bookingPage(bookingUrl, { unit: "u", check_in: "2030-01-01", check_out: "2030-01-03", adults: 2, children: 0 }));
      } catch {
        throw bad("booking_url must be a web address.");
      }
      if (sample.protocol !== "https:" || sample.username || sample.password) throw bad("booking_url must be an https address.");
      if (!bookingHost(bookingUrl)) throw bad("booking_url's host must be written out, without placeholders.");
    }
    // The connection is the token: everything in it sealed with this adapter's key, and no copy kept. A token that
    // never reaches BizPlug is simply never used. Made first, because details that do not fit in one are refused
    // here, before Guesty is asked for one of the day's five access tokens.
    const conn: Connected = { id: kit.tokens.newId(), clientId, clientSecret, listingIds, ...(bookingUrl ? { bookingUrl } : {}) };
    const connectionToken = kit.tokens.issue(conn);
    // Guesty's access token for this client id and secret: the one already kept for exactly these two, else one new
    // one from Guesty, which says whether it takes them. It is kept at once, under the credentials' name: it is good
    // whatever the check of the listings says next, so connecting again with a corrected list asks Guesty for none.
    try {
      await tokens.token(credentialsOf(conn));
    } catch (e) {
      if (e instanceof AdapterError && e.code === "unauthorized") throw bad("Guesty refused this client id and secret.");
      throw e;
    }
    let list: GuestyListing[];
    try {
      list = sorted(await clientOf(conn).listings());
    } catch (e) {
      throw unknownFrom(e);
    }
    const missing = listingIds.filter((x) => !list.some((l) => l._id === x));
    // A few are named: the message stays within what stay/1 allows however many are missing.
    if (missing.length) throw bad(`Guesty has no active listing ${missing.slice(0, 5).join(", ")}${missing.length > 5 ? ` and ${missing.length - 5} more` : ""} on this account.`);
    if (!list.length) throw bad("This Guesty account has no active listings.");
    remember(listingsCache, conn.id, { at: now(), list }, MAX_CACHED);
    return json(200, { connection_token: connectionToken, label: labelOf(list.length) });
  }

  /**
   * After DELETE /v1/connect: the connection's token opens nothing any more, on any instance (the kit wrote that).
   * Guesty's access token is left to end by itself, sealed, within its 24 hours: it belongs to the client id, whose
   * other connections use it, and no call can reach it without that client id and its secret.
   */
  async function disconnected(conn: Connected) {
    listingsCache.delete(conn.id);
  }

  // ---------- stay/1 ----------

  const handle = createStayApp<Connection>(kit, {
    connect,
    disconnected,
    status,
    units,
    calendar,
    quote,
    book,
    bookingState,
    confirm,
    release,
    ...(deps.deadlines ? { deadlines: deps.deadlines } : {}),
  });
  // Only on localhost: anywhere else the adapter did not start.
  const notes = kit.store.durable ? [] : ["no STORE_URL: Guesty's access tokens are kept in memory, and every restart asks Guesty for a new one per client id (it gives five a day); set STORE_URL=file:./.dev/guesty.db to keep them across restarts"];
  return { handle, cfg, kit, notes };
}

/** The adapter as a server runs it, alone or beside others (../kit/src/server.ts). */
export const guesty: AdapterModule = { id: "guesty", create: (env, deps) => createGuesty(env, deps) };
