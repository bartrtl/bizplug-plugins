/**
 * The stay/1 adapter for Starter PMS (the contract: integrations/stay-1.md in msg2ai/bizplug-plugins).
 *
 * One function for each call BizPlug makes; the kit does the rest (BizPlug's signature, the routes, the limits, the
 * error format). Nothing here needs a database: a connection travels sealed in its own token, a quote in its signed
 * offer, a booking in its id. The one thing remembered is that a quote already became a reservation, so that one
 * quote makes one.
 */
import {
  AdapterError,
  MAX_UNITS,
  UNIT_ID,
  bad,
  cap,
  createKit,
  createStayApp,
  fromMinor,
  getJson,
  isoSeconds,
  json,
  plain,
  priceable,
  publicHttps,
  setJson,
  toMinor,
  type AdapterModule,
  type Conn,
  type Env,
  type FetchLike,
  type Kv,
} from "../../src/index.ts";
import { loadConfig } from "./config.ts";
import { PmsClient, RateLimited, Refused, type Account, type Reservation, type Room } from "./pms.ts";

/**
 * A connection: what the business gave when it connected. It is sealed inside the connection token BizPlug holds
 * and kept nowhere else, so there is nothing here to store, back up or leak. Keep it small: a token is at most
 * 2,048 characters.
 */
export type Connection = {
  /** The business's Starter PMS API key. */
  apiKey: string;
  /** The business's own booking page. Unset: no booking link is offered. */
  bookingUrl?: string;
};
type Connected = Conn<Connection>;

export type Deps = { store?: Kv; fetch?: FetchLike; now?: () => number };

/** A quote can be booked for ten minutes (the contract allows fifteen at most). */
const OFFER_MS = 10 * 60_000;
/** BizPlug's checkout page stays open about 31 minutes, and a hold that ends in under 35 is refused. */
const HOLD_MINUTES = 45;
/** A booking link forwards for this long after its quote. */
const LINK_MS = 24 * 3600_000;
/** That a quote became a reservation is remembered this long: far past the quote's own ten minutes. */
const MADE_MS = 24 * 3600_000;
/** After a reservation the booking system may or may not have made, the same quote may be tried again after this long. */
const RETRY_MS = 2 * 60_000;
/** The account and its rooms are read again once they are this old. */
const LISTING_MS = 60_000;
const MAX_REMEMBERED = 2_000;

/** Starter PMS's words for a stay it will not take, as an offer's reason. */
const REASONS: Record<string, string> = { occupied: "dates_unavailable", minimum_stay: "below_minimum_stay", too_many_guests: "too_many_guests" };

type Listing = { account: Account; rooms: Room[] };

export function createAdapter(env: Env, deps: Deps = {}) {
  const cfg = loadConfig(env);
  const kit = createKit<Connection>(cfg, deps);
  const client = (conn: { apiKey: string }) => new PmsClient({ api: cfg.api, fetch: kit.fetch }, conn.apiKey);

  // ---------- what the booking system says about an account ----------

  /** The account and the rooms stay/1 can offer: an id it allows, a name, how many guests; the first 50. */
  async function readListing(conn: { apiKey: string }): Promise<Listing> {
    const pms = client(conn);
    const [account, rooms] = await Promise.all([pms.account(), pms.rooms()]);
    return { account, rooms: rooms.filter((r) => UNIT_ID.test(r.id) && plain(r.name, 120) && r.sleeps >= 1).slice(0, MAX_UNITS) };
  }

  /**
   * Read once a minute for each connection, in this process's memory only. BizPlug asks for up to 20 calendars at
   * the same moment: they all wait for the one reading here instead of each making its own.
   */
  const listings = new Map<string, { at: number; value: Promise<Listing> }>();
  function keep(id: string, value: Promise<Listing>) {
    listings.delete(id);
    if (listings.size >= MAX_REMEMBERED) listings.delete(listings.keys().next().value!);
    listings.set(id, { at: kit.now(), value });
    // A reading that failed is not kept: the next call asks again.
    value.catch(() => listings.get(id)?.value === value && listings.delete(id));
    return value;
  }
  function listingOf(conn: Connected): Promise<Listing> {
    const hit = listings.get(conn.id);
    return hit && kit.now() - hit.at < LISTING_MS ? hit.value : keep(conn.id, readListing(conn));
  }
  async function roomOf(conn: Connected, unit: string) {
    const { account, rooms } = await listingOf(conn);
    const room = rooms.find((r) => r.id === unit);
    if (!room) throw new AdapterError("not_found", "No such unit on this connection.");
    return { account, room };
  }

  const labelOf = (l: Listing) => cap(`Starter PMS: ${plain(l.account.name, 60) || "account"} (${l.rooms.length} room${l.rooms.length === 1 ? "" : "s"})`, 120);
  /** How a stay can be paid, for this connection. Take out what your booking system cannot do (and from the listing). */
  const methods = (conn: Connected) => [...(conn.bookingUrl ? ["partner_link"] : []), "bizplug_checkout", "host_confirms"];

  // ---------- connecting ----------

  /** stay/1 §10, `fields`: the business's API key, checked with the booking system before a token is handed out. */
  async function connect(body: Record<string, unknown>) {
    const f = body.fields && typeof body.fields === "object" ? (body.fields as Record<string, unknown>) : {};
    const apiKey = typeof f.api_key === "string" ? f.api_key.trim() : "";
    // Printable characters only: the key goes into a request header.
    if (!apiKey || apiKey.length > 512 || /[^\x21-\x7e]/.test(apiKey)) throw bad("A Starter PMS API key is required.");
    let bookingUrl: string | undefined;
    if (typeof f.booking_url === "string" && f.booking_url.trim()) {
      const page = publicHttps(f.booking_url, 500);
      if (!page) throw bad("booking_url must be an https address, without a port, a user name or a password.");
      bookingUrl = page.toString();
    }
    let found: Listing;
    try {
      found = await readListing({ apiKey });
    } catch (e) {
      if (e instanceof AdapterError && e.code === "unauthorized") throw bad("Starter PMS does not know this API key.");
      throw e;
    }
    // A connection that could never quote is refused now, with the reason, rather than left to fail in a chat.
    if (!priceable(found.account.currency)) throw bad(`This account's prices are in ${plain(found.account.currency, 10) || "no currency"}, which cannot be passed on safely.`);
    if (!found.rooms.length) throw bad("This Starter PMS account has no room to offer.");
    const conn: Connected = { id: kit.tokens.newId(), apiKey, ...(bookingUrl ? { bookingUrl } : {}) };
    // BizPlug asks for the status right after connecting: it is answered from what was just read.
    void keep(conn.id, Promise.resolve(found));
    return json(200, { connection_token: kit.tokens.issue(conn), label: labelOf(found) });
  }

  // ---------- reading ----------

  /** stay/1 §8: the Test button. It asks the booking system, so a key that stopped working shows here (401). */
  async function status(conn: Connected) {
    const found = await listingOf(conn);
    return json(200, { ok: found.rooms.length > 0, label: labelOf(found), units: found.rooms.length, billing: { state: "free" } });
  }

  /** stay/1 §4: what a guest can book. Names and descriptions are plain text. */
  async function units(conn: Connected) {
    const { rooms } = await listingOf(conn);
    return json(200, {
      units: rooms.map((r) => ({
        id: r.id,
        name: plain(r.name, 120),
        max_guests: r.sleeps,
        ...(Number.isInteger(r.bedrooms) && (r.bedrooms as number) >= 0 ? { bedrooms: r.bedrooms } : {}),
        ...(plain(r.description, 1000) ? { description: plain(r.description, 1000) } : {}),
      })),
    });
  }

  /** stay/1 §5: one entry for every day asked about, in order. A day is open only with a price. */
  async function calendar(conn: Connected, url: URL) {
    const range = kit.read.calendar(url);
    const { account, room } = await roomOf(conn, range.unit);
    const nights = new Map((await client(conn).nights(room.id, range.from, range.to)).map((n) => [n.date, n]));
    const days = range.dates.map((date) => {
      const n = nights.get(date);
      // A night the booking system left out, or priced in a way that cannot be passed on exactly, is not open.
      const price = n?.free ? toMinor(n.price, account.currency) : null;
      const min = n && Number.isInteger(n.min_nights) && (n.min_nights as number) > 1 ? { min_nights: n.min_nights as number } : {};
      return price !== null && price > 0 ? { date, available: true, price, ...min } : { date, available: false, ...min };
    });
    return json(200, { unit: room.id, currency: account.currency, minor_unit: true, days });
  }

  /**
   * stay/1 §6: the binding price of one stay, signed. Nothing is written anywhere: what /v1/book needs again is in
   * the offer itself. The price is the booking system's own, never one added up here.
   */
  async function quote(conn: Connected, body: Record<string, unknown>) {
    const stay = kit.read.stay(body);
    const { account, room } = await roomOf(conn, stay.unit);
    // What the contract fixes about an offer (who signs, for which listing, until when, the stay asked) is the kit's.
    const draft = { ...kit.offers.draft(conn, stay, { validMs: OFFER_MS }), property: { property_id: room.id, name: plain(room.name, 120) } };
    const checkout = methods(conn);
    const unavailable = (reason: string) => json(200, { state: "unavailable", offer: kit.offers.sign({ ...draft, availability: { available: false, reason }, booking: { checkout } }) });
    if (stay.adults + stay.children > room.sleeps) return unavailable("too_many_guests");
    const price = await client(conn).price(room.id, stay);
    if (!price.available) return unavailable(REASONS[price.reason] ?? "dates_unavailable");

    // The total and what it is made of, exact, or no quote at all: an amount is never rounded or guessed.
    const total = toMinor(price.total, account.currency);
    const breakdown = price.nights.map((n) => ({ date: n.date, nightly_rate: toMinor(n.price, account.currency) }));
    const adjustments = price.fees.map((f) => ({ label: plain(f.label, 60), amount: toMinor(f.amount, account.currency) }));
    if (total === null || total <= 0 || breakdown.some((b) => b.nightly_rate === null) || adjustments.some((a) => a.amount === null || !a.label))
      return json(200, { state: "unknown", reason: "Starter PMS gave a price that cannot be passed on exactly." });

    let link: string | undefined;
    if (conn.bookingUrl) {
      // The business's own page, with the stay in its address. The guest gets a link on this adapter's host that
      // forwards there: only this adapter can make one, and it ends with the connection.
      const page = new URL(conn.bookingUrl);
      for (const [k, v] of Object.entries({ room: room.id, check_in: stay.check_in, check_out: stay.check_out, adults: stay.adults, children: stay.children })) page.searchParams.set(k, String(v));
      link = kit.links.mint(conn, page.toString(), kit.now() + LINK_MS);
    }
    return json(200, {
      state: "quoteable",
      offer: kit.offers.sign({
        ...draft,
        availability: { available: true },
        price: { currency: account.currency, agent_total: total, minor_unit: true, exact: true, breakdown, adjustments },
        ...(account.check_in_time && account.check_out_time ? { rules: { check_in_time: account.check_in_time, check_out_time: account.check_out_time } } : {}),
        booking: { checkout, ...(link ? { direct_booking_url: link } : {}) },
      }),
    });
  }

  // ---------- booking ----------

  /** stay/1 §7.1: a booking link, a hold for BizPlug's checkout, or a request the host answers. */
  async function book(conn: Connected, body: Record<string, unknown>) {
    const stay = kit.read.stay(body);
    // Throws unless the offer carries this adapter's signature, was made for this very connection and says "available".
    const { offer, key } = kit.offers.read(conn, body.offer);
    const quoted = offer as { price: { agent_total: number; currency: string }; booking: { checkout: string[]; direct_booking_url?: string } };
    if (!kit.offers.sameStay(offer, stay)) throw bad("The stay is not the one quoted.");
    const method = body.method;
    if (typeof method !== "string" || !quoted.booking.checkout.includes(method)) throw bad("This quote does not allow that method.");
    const expired = kit.offers.validUntil(offer) <= kit.now();
    if (method === "partner_link") {
      if (expired || !quoted.booking.direct_booking_url) throw bad("The quote has expired; ask for a new one.");
      return json(200, { state: "redirect", url: quoted.booking.direct_booking_url });
    }
    const guest = kit.read.guest(body);

    // One quote makes one reservation, however often the call is repeated and on whichever instance. A repeat
    // answers what the first call answered. `add` is true for exactly one caller, and the claim outlives the quote:
    // an adapter that stops halfway leaves the claim behind, never a second reservation.
    const made = `made:${key}`;
    const answered = async () => {
      const before = await getJson<{ method: string; answer: Record<string, unknown> }>(kit.store, made);
      if (!before) return null;
      if (before.method !== method) throw bad("This quote was already booked another way; ask for a new one.");
      return json(200, before.answer);
    };
    const earlier = await answered();
    if (earlier) return earlier;
    if (expired) throw bad("The quote has expired; ask for a new one.");
    if (!(await kit.store.add(made, "", MADE_MS))) {
      const meanwhile = await answered();
      if (meanwhile) return meanwhile;
      throw new AdapterError("upstream_unavailable", "This booking is being made; try again shortly.", 5);
    }

    const hold = method === "bizplug_checkout";
    let r: Reservation;
    try {
      r = await client(conn).reserve({
        room: stay.unit,
        from: stay.check_in,
        to: stay.check_out,
        adults: stay.adults,
        children: stay.children,
        status: hold ? "held" : "requested",
        ...(hold ? { hold_minutes: HOLD_MINUTES } : {}),
        guest,
        note: `BizPlug plug-in. Quoted ${fromMinor(quoted.price.agent_total, quoted.price.currency)} ${quoted.price.currency}.`,
      });
    } catch (e) {
      // The booking system said no (a refusal, the key, the rate limit): certainly nothing was made, and the claim
      // is given back. After anything else (no answer in time, a 5xx, an answer that cannot be read) a reservation
      // may exist: the claim is kept for two minutes, so a retry cannot book twice, then the quote may be tried again.
      const nothingMade = e instanceof Refused || e instanceof RateLimited || (e instanceof AdapterError && e.code === "unauthorized");
      await (nothingMade ? kit.store.delete(made) : kit.store.set(made, "", RETRY_MS)).catch(() => undefined);
      if (e instanceof Refused && e.answered === 409) throw new AdapterError("unavailable", "The stay was taken since the quote.");
      throw e;
    }
    // The booking id: the booking system's own id and the signed total, tagged for this connection. Asking about
    // the booking later needs no record, and nobody else's token opens it.
    const id = kit.refs.mint(conn, method, [r.id, quoted.price.agent_total, quoted.price.currency]);
    const answer = hold ? { state: "held", id, hold_until: isoSeconds(Date.parse(r.held_until!)) } : { state: "requested", id };
    // If this write fails the claim stays as it is: the reservation exists, and nothing books the quote again.
    await setJson(kit.store, made, { method, answer }, MADE_MS).catch(() => console.error(`${cfg.name}: a reservation was made but could not be recorded`));
    return json(200, answer);
  }

  /** What a booking id names. Only an id this adapter made for this connection opens; `hold` asks for a hold's. */
  function bookingOf(conn: Connected, id: string, only?: "hold") {
    const held = kit.refs.open(conn, "bizplug_checkout", id);
    const parts = held ?? (only ? null : kit.refs.open(conn, "host_confirms", id));
    if (!parts) throw new AdapterError("not_found", "No such booking on this connection.");
    return { reservationId: parts[0], total: Number(parts[1]), currency: parts[2] };
  }
  /** A refusal of a call about one reservation, in stay/1's words. */
  const refusal = (e: unknown, conflict: string) => {
    if (e instanceof Refused && e.answered === 404) return new AdapterError("not_found", "No such booking on this connection.");
    if (e instanceof Refused && e.answered === 409) return new AdapterError("unavailable", conflict);
    return e;
  };

  /** stay/1 §7.2, GET: where a hold or a request stands, as the booking system says it. */
  async function bookingState(conn: Connected, id: string) {
    const b = bookingOf(conn, id);
    const r = await client(conn).reservation(b.reservationId).catch((e) => Promise.reject(refusal(e, "The booking cannot be read right now.")));
    const over = r.status === "held" && Date.parse(r.held_until ?? "") <= kit.now();
    const state = r.status === "cancelled" || over ? "released" : r.status;
    return json(200, { state, id, ...(state === "confirmed" ? { reservation_id: r.id } : {}) });
  }

  /**
   * stay/1 §7.2: after BizPlug's checkout was paid. BizPlug repeats the call until it answers `confirmed`, so the
   * same call twice must confirm once: here the booking system answers a confirmed reservation again. Where yours
   * would record a payment twice, claim `paid:<id>` with kit.store.add first.
   */
  async function confirm(conn: Connected, id: string, body: Record<string, unknown>) {
    const b = bookingOf(conn, id, "hold");
    const p = body.payment && typeof body.payment === "object" ? (body.payment as Record<string, unknown>) : {};
    // What BizPlug charged must be the total this adapter signed: the booking id carries it.
    if (p.amount !== b.total || p.currency !== b.currency) throw bad("The payment is not the amount that was quoted.");
    const reference = plain(p.reference, 200);
    if (!reference) throw bad("payment.reference is required.");
    const r = await client(conn)
      .confirm(b.reservationId, { reference, amount: fromMinor(b.total, b.currency) })
      .catch((e) => Promise.reject(refusal(e, "The hold was over before the payment.")));
    if (r.status !== "confirmed") throw new AdapterError("upstream_unavailable", "Starter PMS did not confirm the reservation.");
    return json(200, { state: "confirmed", reservation_id: r.id });
  }

  /** stay/1 §7.2, DELETE: a hold whose payment failed or ran out is given back. */
  async function release(conn: Connected, id: string) {
    const b = bookingOf(conn, id, "hold");
    try {
      await client(conn).cancel(b.reservationId);
    } catch (e) {
      if (e instanceof Refused && e.answered === 409) throw bad("This stay is confirmed; it cannot be released here.");
      // Already gone is released.
      if (!(e instanceof Refused && e.answered === 404)) throw e;
    }
    return json(200, { state: "released" });
  }

  const handle = createStayApp<Connection>(kit, {
    connect,
    // After DELETE /v1/connect: the kit has ended the token on every instance; this forgets what was read for it.
    disconnected: (conn) => void listings.delete(conn.id),
    status,
    units,
    calendar,
    quote,
    book,
    bookingState,
    confirm,
    release,
  });
  return { handle, cfg, kit };
}

/** The adapter as a server runs it, alone or beside others (the kit's server.ts). */
export const adapter: AdapterModule = { id: "starter", create: (env, deps) => createAdapter(env, deps) };
