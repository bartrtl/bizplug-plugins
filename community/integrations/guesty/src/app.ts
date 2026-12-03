/**
 * The stay/1 adapter for Guesty (docs/stay-contract.md in BizPlug's repository; contracts/stay-1.openapi.json).
 * `createApp` returns a fetch-style handler: Request in, Response out. server.ts runs it on node:http.
 */
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { AdapterError, bad } from "./errors.ts";
import { GuestyClient, GuestyError, requestToken, type FetchLike, type GuestyDay, type GuestyListing } from "./guesty.ts";
import { signJws, verifyJws } from "./jws.ts";
import { fromMinor } from "./money.ts";
import { seal } from "./seal.ts";
import { SignatureVerifier } from "./signature.ts";
import { alternatives, bookingHost, bookingPage, calendarDays, DATE, dayNo, isoDay, isoSeconds, pickRatePlan, rulesOf, stayProblem, toUnit, UNIT_ID } from "./mapping.ts";
import type { Config } from "./config.ts";
import type { Booking, BookingState, Connection, OfferRecord, Store } from "./store.ts";

export type AppDeps = { cfg: Config; store: Store; fetch: FetchLike; now?: () => number };

const OFFER_MINUTES = 10;
// Guesty's reservedUntil choices are 0.17, 0.25, 0.5, then 12 hours. stay/1 asks for a hold of at least 35 minutes
// (BizPlug's checkout page lives about 31), so the hold is 12 hours and BizPlug releases it with DELETE /v1/book/{id}
// when the payment fails or its page expires.
const HOLD_HOURS = 12;
const CLAIM_MS = 2 * 60_000;
const MAX_BODY = 64 * 1024;
const LISTINGS_TTL_MS = 5 * 60_000;
const CHECKOUT_METHODS = ["partner_link", "bizplug_checkout", "host_confirms"] as const;
type Method = (typeof CHECKOUT_METHODS)[number];

const json = (status: number, body: unknown, headers: Record<string, string> = {}) =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json; charset=utf-8", "cache-control": "no-store", ...headers } });

const errorResponse = (e: AdapterError) =>
  json(e.status, { error: { code: e.code, message: e.message } }, e.retryAfter ? { "retry-after": String(e.retryAfter) } : {});

const sha256 = (s: string) => createHash("sha256").update(s).digest("hex");
const int = (v: unknown, min: number, max: number) => Number.isInteger(v) && (v as number) >= min && (v as number) <= max;

export function createApp(deps: AppDeps) {
  const { cfg, store } = deps;
  const now = deps.now ?? Date.now;
  const signatures = new SignatureVerifier(cfg, deps.fetch, store, now);
  const listingsCache = new Map<string, { at: number; list: GuestyListing[] }>();
  const locks = new Map<string, Promise<unknown>>();
  const basePath = cfg.baseUrl.pathname.replace(/\/$/, "");
  const host = cfg.baseUrl.hostname;

  /** One at a time per booking, so a doubled confirm confirms once. */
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

  async function connectionOf(req: Request): Promise<Connection> {
    const m = /^Bearer (\S{16,2048})$/.exec(req.headers.get("authorization") ?? "");
    const conn = m ? await store.connectionByTokenHash(sha256(m[1])) : null;
    if (!conn) throw new AdapterError("unauthorized", "Unknown or revoked connection token.");
    return conn;
  }

  async function listingsOf(conn: Connection, client: GuestyClient, fresh = false): Promise<GuestyListing[]> {
    const hit = listingsCache.get(conn.id);
    if (!fresh && hit && now() - hit.at < LISTINGS_TTL_MS) return hit.list;
    const list = (await client.listings()).sort((a, b) => (a.title ?? a.nickname ?? "").localeCompare(b.title ?? b.nickname ?? ""));
    listingsCache.set(conn.id, { at: now(), list });
    return list;
  }

  async function listingOf(conn: Connection, client: GuestyClient, unit: unknown): Promise<GuestyListing> {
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

  // ---------- handlers ----------

  async function status(conn: Connection) {
    const client = new GuestyClient({ ...deps, now }, conn);
    const list = await listingsOf(conn, client, true).catch((e) => Promise.reject(unknownFrom(e)));
    return json(200, { ok: true, label: conn.label, units: Math.min(list.length, 50), billing: { state: "free" } });
  }

  async function units(conn: Connection) {
    const client = new GuestyClient({ ...deps, now }, conn);
    const list = await listingsOf(conn, client).catch((e) => Promise.reject(unknownFrom(e)));
    return json(200, { units: list.slice(0, 50).map(toUnit) });
  }

  async function calendar(conn: Connection, url: URL) {
    const unit = url.searchParams.get("unit");
    const from = url.searchParams.get("from") ?? "";
    const to = url.searchParams.get("to") ?? "";
    if (!DATE.test(from) || !DATE.test(to) || Number.isNaN(dayNo(from)) || Number.isNaN(dayNo(to))) throw bad("from and to must be YYYY-MM-DD.");
    if (dayNo(to) < dayNo(from)) throw bad("to must not be before from.");
    if (dayNo(to) - dayNo(from) + 1 > 62) throw bad("At most 62 days.");
    const client = new GuestyClient({ ...deps, now }, conn);
    try {
      const l = await listingOf(conn, client, unit);
      const raw = await client.calendar(l._id, from, to);
      const c = calendarDays(raw, from, to, l.prices?.currency ?? "USD");
      return json(200, { unit: l._id, currency: c.currency, minor_unit: true, days: c.days });
    } catch (e) {
      throw unknownFrom(e);
    }
  }

  async function quote(conn: Connection, body: Record<string, unknown>) {
    const client = new GuestyClient({ ...deps, now }, conn);
    const s = stayOf(body);
    const l = await listingOf(conn, client, body.unit).catch((e) => Promise.reject(unknownFrom(e)));
    const unit = l._id;
    const guests = s.adults + s.children;
    const generated = now();
    const base = {
      kind: "verified_stay_offer",
      protocol_version: "0.1",
      canonical_domain: host,
      node_id: cfg.listingId,
      generated_at: isoSeconds(generated),
      valid_until: isoSeconds(generated + OFFER_MINUTES * 60_000),
      request: { check_in: s.check_in, check_out: s.check_out, guests, unit, adults: s.adults, children: s.children },
      property: { property_id: unit, name: toUnit(l).name },
    };
    const checkout: Method[] = [...(conn.bookingUrl ? (["partner_link"] as const) : []), "bizplug_checkout", "host_confirms"];
    const sign = (offer: Record<string, unknown>) => ({ kind: "signed_verified_stay_offer", protocol_version: "0.1", offer, signature: { jws: signJws(offer, cfg.signingKey, cfg.publicKey.kid!) } });

    // The calendar first: min nights, closed to arrival or departure and booked nights make the stay unavailable
    // (BizPlug treats them as advisory, so the quote must say so), and it gives nearby dates to suggest.
    const today = Math.floor(now() / 86_400_000);
    const from = Math.max(today, dayNo(s.check_in) - 7);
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
    const offerId = randomUUID();
    const bookingUrl = conn.bookingUrl ? `${cfg.baseUrl.toString().replace(/\/$/, "")}/go/${offerId}` : undefined;
    const offer = {
      ...base,
      offer_id: offerId,
      availability: { available: true },
      price: { currency: pick.price.currency, agent_total: pick.price.total, public_total: pick.price.total, minor_unit: true, exact: true, breakdown: pick.price.breakdown, adjustments: pick.price.adjustments },
      rules: rulesOf(l),
      booking: { checkout, ...(bookingUrl ? { direct_booking_url: bookingUrl } : {}) },
      agent_permission: { may_quote_as_official_direct_offer: true },
    };
    const record: OfferRecord = {
      id: offerId,
      connectionId: conn.id,
      unit,
      checkIn: s.check_in,
      checkOut: s.check_out,
      adults: s.adults,
      children: s.children,
      quoteId: q._id,
      ratePlanId: pick.plan.ratePlan?._id,
      total: pick.price.total,
      currency: pick.price.currency,
      validUntil: generated + OFFER_MINUTES * 60_000,
      checkout,
      bookingUrl: conn.bookingUrl ? bookingPage(conn.bookingUrl, { unit, ...s }) : undefined,
      expiresAt: generated + 24 * 3600_000,
    };
    await store.putOffer(record);
    return json(200, { state: "quoteable", offer: sign(offer) });
  }

  async function book(conn: Connection, body: Record<string, unknown>) {
    const method = body.method as Method;
    if (!CHECKOUT_METHODS.includes(method)) throw bad(`method must be one of ${CHECKOUT_METHODS.join(", ")}.`);
    const s = stayOf(body);
    const v = verifyJws(body.offer, { keys: [cfg.publicKey] });
    if (!v.ok || typeof v.payload.offer_id !== "string") throw bad("offer is not a quote this adapter signed.");
    const o = await store.offer(v.payload.offer_id);
    if (!o || o.connectionId !== conn.id) throw bad("offer is not a quote for this connection.");
    if (o.validUntil <= now()) throw bad("The quote has expired; ask for a new one.");
    if (o.unit !== body.unit || o.checkIn !== s.check_in || o.checkOut !== s.check_out || o.adults !== s.adults || o.children !== s.children) throw bad("The stay is not the one quoted.");
    if (!o.checkout.includes(method)) throw bad("This quote does not allow that method.");
    if (method === "partner_link") return json(200, { state: "redirect", url: `${cfg.baseUrl.toString().replace(/\/$/, "")}/go/${o.id}` });

    const g = body.guest as Record<string, unknown> | undefined;
    const name = typeof g?.name === "string" ? g.name.trim().slice(0, 120) : "";
    const email = typeof g?.email === "string" ? g.email.trim().slice(0, 200) : "";
    const phone = typeof g?.phone === "string" ? g.phone.trim().slice(0, 40) : "";
    if (!name) throw bad("guest.name is required.");
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) throw bad("guest.email must be an email address.");
    const [first, ...rest] = name.split(/\s+/);
    const guest = { firstName: first, lastName: rest.join(" ") || "-", email, phones: phone ? [phone] : [] }; // [verify] Guesty requires phones and lastName

    const client = new GuestyClient({ ...deps, now }, conn);
    let r;
    try {
      r = await client.reserve({ quoteId: o.quoteId, ratePlanId: o.ratePlanId, status: method === "bizplug_checkout" ? "reserved" : "inquiry", reservedUntil: HOLD_HOURS, guest });
    } catch (e) {
      if (e instanceof GuestyError && e.status >= 400 && e.status < 500) {
        // Taken since the quote? Ask the calendar before saying so.
        const raw = await client.calendar(o.unit, o.checkIn, isoDay(dayNo(o.checkOut) - 1)).catch(() => null);
        const days = new Map((raw ?? []).map((d) => [d.date?.slice(0, 10), d]));
        if (raw && stayProblem(days, o.checkIn, o.checkOut, o.adults + o.children, undefined)) throw new AdapterError("unavailable", "The stay was taken since the quote.");
        throw new AdapterError("upstream_unavailable", `Guesty refused the booking (${e.status}).`);
      }
      throw e;
    }
    const created = now();
    const booking: Booking = {
      id: r.reservationId,
      connectionId: conn.id,
      method,
      offerId: o.id,
      total: o.total,
      currency: o.currency,
      state: method === "bizplug_checkout" ? "held" : "requested",
      ...(method === "bizplug_checkout" ? { holdUntil: created + HOLD_HOURS * 3600_000 } : {}),
      createdAt: new Date(created).toISOString(),
    };
    await store.putBooking(booking);
    return json(200, method === "bizplug_checkout" ? { state: "held", id: booking.id, hold_until: isoSeconds(booking.holdUntil!) } : { state: "requested", id: booking.id });
  }

  async function bookingOf(conn: Connection, id: string) {
    const b = await store.booking(id);
    if (!b || b.connectionId !== conn.id) throw new AdapterError("not_found", "No such booking on this connection.");
    return b;
  }

  /** Guesty's status as stay/1's, for this booking's method. */
  const stateOf = (b: Booking, guestyStatus: string | undefined): BookingState => {
    const st = (guestyStatus ?? "").toLowerCase();
    if (st === "confirmed" || st === "checked_in" || st === "checked_out" || st === "completed") return "confirmed";
    if (b.method === "bizplug_checkout") return st === "reserved" ? (b.holdUntil && b.holdUntil > now() ? "held" : "released") : "released";
    if (st === "inquiry" || st === "awaiting_payment" || st === "reserved") return "requested";
    return "declined";
  };

  async function bookingState(conn: Connection, id: string) {
    const b = await bookingOf(conn, id);
    if (b.state === "confirming") return json(200, { state: "held", hold_until: isoSeconds(b.holdUntil!) });
    if (b.state === "confirmed" && b.payment?.recorded) return json(200, { state: "confirmed", reservation_id: b.reservationId ?? b.id });
    const client = new GuestyClient({ ...deps, now }, conn);
    const r = await client.reservation(b.id).catch((e) => Promise.reject(unknownFrom(e)));
    const state = b.state === "confirmed" ? "confirmed" : stateOf(b, r?.status);
    const reservationId = r?.confirmationCode ?? b.reservationId ?? b.id;
    if (state !== b.state) await store.updateBooking(b.id, { state, ...(state === "confirmed" ? { reservationId } : {}) });
    return json(200, { state, ...(state === "confirmed" ? { reservation_id: reservationId } : {}), ...(state === "held" ? { hold_until: isoSeconds(b.holdUntil!) } : {}) });
  }

  /**
   * Confirms a paid hold once, across every instance: the hold is claimed in the store first (held → confirming, an
   * atomic conditional update), so only one instance confirms it in Guesty and records the payment. A claim left by an
   * instance that stopped may be taken over after 2 minutes.
   */
  async function confirm(conn: Connection, id: string, body: Record<string, unknown>) {
    const p = body.payment as Record<string, unknown> | undefined;
    if (!p || !["stripe", "checkout-com", "dibsy"].includes(p.provider as string) || typeof p.reference !== "string" || !p.reference || p.reference.length > 128 || !int(p.amount, 0, Number.MAX_SAFE_INTEGER) || typeof p.currency !== "string")
      throw bad("payment needs provider, reference, amount (minor units) and currency.");
    return locked(id, async () => {
      const b = await bookingOf(conn, id);
      if (b.method !== "bizplug_checkout") throw bad("Only a hold made for BizPlug's checkout is confirmed.");
      if (p.amount !== b.total || p.currency !== b.currency) throw bad("The payment is not the quoted total.");
      const done = (x: Booking) => json(200, { state: "confirmed", reservation_id: x.reservationId ?? x.id });
      if (b.payment && b.payment.reference !== p.reference) throw bad("This booking was confirmed with another payment.");
      if (b.state === "confirmed" && b.payment?.recorded) return done(b);
      if (b.state === "released") throw new AdapterError("unavailable", "The hold was released before the payment.");
      const payment = { provider: p.provider as string, reference: p.reference as string, amount: b.total, currency: b.currency, recorded: false };
      const at = now();
      const claimed = await store.transitionBooking(b.id, ["held", "confirming", "confirmed"], { state: b.state === "confirmed" ? "confirmed" : "confirming", claimedAt: at, payment: b.payment ?? payment }, at - CLAIM_MS);
      if (!claimed) {
        const again = await bookingOf(conn, id);
        if (again.payment && again.payment.reference !== p.reference) throw bad("This booking was confirmed with another payment.");
        if (again.state === "confirmed" && again.payment?.recorded) return done(again);
        if (again.state === "released") throw new AdapterError("unavailable", "The hold was released before the payment.");
        throw new AdapterError("upstream_unavailable", "This payment is being confirmed; ask again in a few seconds.", 5);
      }
      const client = new GuestyClient({ ...deps, now }, conn);
      let reservationId = b.reservationId ?? b.id;
      try {
        if (b.state !== "confirmed") {
          const r = await client.reservation(b.id);
          const st = (r?.status ?? "").toLowerCase();
          if (st !== "confirmed") {
            if (st !== "reserved") {
              await store.updateBooking(b.id, { state: "released", claimedAt: 0 });
              throw new AdapterError("unavailable", "The hold had expired or was released before the payment.");
            }
            await client.setStatus(b.id, "confirmed");
          }
          reservationId = r?.confirmationCode ?? reservationId;
          await store.updateBooking(b.id, { state: "confirmed", reservationId });
        }
        await client.recordPayment(b.id, fromMinor(b.total, b.currency), `Paid in BizPlug checkout (${payment.provider} ${payment.reference}).`);
        await store.updateBooking(b.id, { payment: { ...(b.payment ?? payment), recorded: true }, claimedAt: 0 });
      } catch (e) {
        if (!(e instanceof AdapterError && e.code === "unavailable")) await store.updateBooking(b.id, { claimedAt: 0 }).catch(() => undefined);
        throw unknownFrom(e);
      }
      return json(200, { state: "confirmed", reservation_id: reservationId });
    });
  }

  async function release(conn: Connection, id: string) {
    return locked(id, async () => {
      const b = await bookingOf(conn, id);
      if (b.method !== "bizplug_checkout") throw bad("Only a hold made for BizPlug's checkout is released.");
      if (b.state === "confirmed") throw bad("This booking is confirmed and paid; cancel it in Guesty.");
      if (b.state === "confirming") throw bad("This hold is being confirmed with a payment.");
      if (b.state !== "released") {
        const client = new GuestyClient({ ...deps, now }, conn);
        const r = await client.reservation(b.id).catch((e) => Promise.reject(unknownFrom(e)));
        if ((r?.status ?? "").toLowerCase() === "reserved")
          await client.setStatus(b.id, "canceled", { canceledBy: "GUEST", cancellationReason: "Payment not completed in BizPlug checkout" }).catch((e) => Promise.reject(unknownFrom(e)));
        await store.updateBooking(b.id, { state: "released" });
      }
      return json(200, { state: "released" });
    });
  }

  async function connect(body: Record<string, unknown>) {
    const f = body.fields as Record<string, unknown> | undefined;
    if (!f || typeof f !== "object") throw bad("fields is required.");
    const clientId = typeof f.client_id === "string" ? f.client_id.trim() : "";
    const clientSecret = typeof f.client_secret === "string" ? f.client_secret.trim() : "";
    if (!clientId || !clientSecret || clientId.length > 200 || clientSecret.length > 500) throw bad("Guesty client id and client secret are required.");
    const listingIds = typeof f.listing_ids === "string" ? f.listing_ids.split(/[\s,]+/).filter(Boolean) : [];
    if (listingIds.some((x) => !/^[a-f0-9]{24}$/i.test(x)) || listingIds.length > 50) throw bad("listing_ids must be up to 50 Guesty listing ids, separated by commas.");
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
    let token;
    try {
      token = await requestToken(deps.fetch, cfg, clientId, clientSecret);
    } catch (e) {
      if (e instanceof GuestyError) throw bad("Guesty refused this client id and secret.");
      throw e;
    }
    const conn: Connection = {
      id: randomUUID(),
      tokenHash: "",
      clientId,
      clientSecret: seal(clientSecret, cfg.sealKey),
      ...(bookingUrl ? { bookingUrl } : {}),
      listingIds,
      label: "Guesty",
      createdAt: new Date(now()).toISOString(),
      guestyToken: { sealed: seal(token.token, cfg.sealKey), expiresAt: now() + token.expiresIn * 1000 },
      lastTokenAt: now(),
    };
    const client = new GuestyClient({ ...deps, now }, conn);
    // The client reads the connection back from the store; keep it there unreachable until it is checked.
    const connectionToken = `gst_${randomBytes(32).toString("base64url")}`;
    await store.putConnection({ ...conn, tokenHash: `pending-${conn.id}` });
    let list: GuestyListing[];
    try {
      list = await client.listings();
    } catch (e) {
      await store.deleteConnection(conn.id);
      throw unknownFrom(e);
    }
    const missing = listingIds.filter((id) => !list.some((l) => l._id === id));
    if (missing.length) {
      await store.deleteConnection(conn.id);
      throw bad(`Guesty has no active listing ${missing.join(", ")} on this account.`);
    }
    if (!list.length) {
      await store.deleteConnection(conn.id);
      throw bad("This Guesty account has no active listings.");
    }
    const label = `Guesty: ${list.length} listing${list.length === 1 ? "" : "s"}${list.length > 50 ? " (first 50 offered)" : ""}`;
    await store.updateConnection(conn.id, { tokenHash: sha256(connectionToken), label });
    return json(200, { connection_token: connectionToken, label });
  }

  /** Only ever to the host of the booking page the connected business saved; nothing in the request decides it. */
  async function goTo(offerId: string) {
    const o = await store.offer(offerId);
    const conn = o?.bookingUrl ? await store.connection(o.connectionId) : null;
    const host = conn?.bookingUrl ? bookingHost(conn.bookingUrl) : null;
    let target: URL | null = null;
    try {
      target = o?.bookingUrl ? new URL(o.bookingUrl) : null;
    } catch {
      target = null;
    }
    if (!o || !target || !host || target.protocol !== "https:" || target.hostname !== host) return new Response("This booking link has expired. Ask for the price again.", { status: 404, headers: { "content-type": "text/plain; charset=utf-8" } });
    return new Response(null, { status: 302, headers: { location: target.toString(), "cache-control": "no-store" } });
  }

  // ---------- routing ----------

  return async function handle(req: Request): Promise<Response> {
    try {
      const incoming = new URL(req.url);
      // Only a plain path: "//host/..." would be read as another host, and is nobody's stay/1 call.
      if (incoming.pathname.includes("//") || incoming.pathname.includes("\\")) throw new AdapterError("not_found", "Not a stay/1 call.");
      // The URL BizPlug called: this adapter's public origin, with the path and query as received.
      const url = new URL(cfg.baseUrl.origin + incoming.pathname + incoming.search);
      // Only under base_url's path: other adapters may share the host.
      if (basePath && url.pathname !== basePath && !url.pathname.startsWith(`${basePath}/`)) throw new AdapterError("not_found", "Not a stay/1 call.");
      const path = url.pathname.slice(basePath.length) || "/";
      const m = req.method;
      if (m === "GET" && path === "/.well-known/jwks.json") return json(200, { keys: [cfg.publicKey] }, { "cache-control": "public, max-age=3600" });
      const go = /^\/go\/([0-9a-f-]{36})$/.exec(path);
      if (m === "GET" && go) return await goTo(go[1]);
      if (!path.startsWith("/v1/")) throw new AdapterError("not_found", "Not a stay/1 call.");

      const raw = m === "GET" || m === "DELETE" ? Buffer.alloc(0) : Buffer.from(await req.arrayBuffer());
      if (raw.length > MAX_BODY) throw bad("The body is too large.");
      let body: Record<string, unknown> = {};
      if (raw.length) {
        try {
          body = JSON.parse(raw.toString("utf8"));
        } catch {
          throw bad("The body must be JSON.");
        }
        if (!body || typeof body !== "object" || Array.isArray(body)) throw bad("The body must be a JSON object.");
      }
      const signed = path.startsWith("/v1/connect") || path.startsWith("/v1/book");
      const sig = req.headers.get("bizplug-signature");
      if (signed || cfg.requireSignedReads) await signatures.verify(m, url, sig, raw);

      if (path === "/v1/connect" && m === "POST") return await connect(body);
      if (path === "/v1/connect/token" && m === "POST") throw new AdapterError("not_found", "This adapter connects with fields, not a redirect.");
      const conn = await connectionOf(req);
      if (path === "/v1/connect" && m === "DELETE") {
        await store.deleteConnection(conn.id);
        listingsCache.delete(conn.id);
        return json(200, { ok: true });
      }
      if (path === "/v1/status" && m === "GET") return await status(conn);
      if (path === "/v1/units" && m === "GET") return await units(conn);
      if (path === "/v1/calendar" && m === "GET") return await calendar(conn, url);
      if (path === "/v1/quote" && m === "POST") return await quote(conn, body);
      if (path === "/v1/book" && m === "POST") return await book(conn, body);
      const b = /^\/v1\/book\/([A-Za-z0-9_-]{1,128})(\/confirm)?$/.exec(path);
      if (b && !b[2] && m === "GET") return await bookingState(conn, b[1]);
      if (b && !b[2] && m === "DELETE") return await release(conn, b[1]);
      if (b && b[2] && m === "POST") return await confirm(conn, b[1], body);
      throw new AdapterError("not_found", "Not a stay/1 call.");
    } catch (e) {
      if (e instanceof AdapterError) return errorResponse(e);
      // Never the error's text: it may carry a Guesty answer with guest details.
      console.error("bizplug-guesty: unexpected error", e instanceof Error ? e.name : typeof e);
      return errorResponse(new AdapterError("upstream_unavailable", "The adapter could not answer."));
    }
  };
}
