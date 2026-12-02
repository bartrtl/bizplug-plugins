/**
 * The stay/1 adapter for Hospitable (integrations/stay-1.md and stay-1.openapi.json in msg2ai/bizplug-plugins).
 * `createApp` returns a fetch-style handler: Request in, Response out. server.ts runs it on node:http.
 */
import { createHash, randomBytes, randomUUID, timingSafeEqual } from "node:crypto";
import { AdapterError, bad } from "./errors.ts";
import { HospitableClient, HospitableError, oauthAuth, requestTokens, type FetchLike, type HospitableDay, type HospitableProperty } from "./hospitable.ts";
import { signJws, verifyJws } from "./jws.ts";
import { seal } from "./seal.ts";
import { SignatureVerifier } from "./signature.ts";
import { alternatives, calendarCurrency, calendarDays, covered, DATE, dayNo, daysByDate, isoDay, isoSeconds, maxGuests, offerable, parseQuote, rulesOf, stayProblem, toUnit, UNIT_ID } from "./mapping.ts";
import type { Config } from "./config.ts";
import type { Connection, OfferRecord, Store } from "./store.ts";

export type AppDeps = { cfg: Config; store: Store; fetch: FetchLike; now?: () => number };

const OFFER_MINUTES = 10;
const MAX_BODY = 64 * 1024;
const PROPERTIES_TTL_MS = 5 * 60_000;
const MAX_UNITS = 50;
const MAX_CACHED = 2_000;
const CALENDAR_DAYS = 62;
/** stay/1 §10: a one-time code is good for 10 minutes. */
const CODE_MS = 10 * 60_000;
const COOKIE = "bizplug_connect";
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
/** Hospitable takes the booking and the payment in its own booking flow, opened from the quote's link. */
const CHECKOUT = ["partner_link"];

const json = (status: number, body: unknown, headers: Record<string, string> = {}) =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json; charset=utf-8", "cache-control": "no-store", ...headers } });

const page = (status: number, message: string, headers: Record<string, string> = {}) =>
  new Response(message, { status, headers: { "content-type": "text/plain; charset=utf-8", "cache-control": "no-store", "x-content-type-options": "nosniff", ...headers } });

const errorResponse = (e: AdapterError) =>
  json(e.status, { error: { code: e.code, message: e.message } }, e.retryAfter ? { "retry-after": String(e.retryAfter) } : {});

const sha256 = (s: string) => createHash("sha256").update(s).digest("hex");
const int = (v: unknown, min: number, max: number) => Number.isInteger(v) && (v as number) >= min && (v as number) <= max;
const same = (a: string, b: string) => a.length === b.length && timingSafeEqual(Buffer.from(a), Buffer.from(b));

export function createApp(deps: AppDeps) {
  const { cfg, store } = deps;
  const now = deps.now ?? Date.now;
  const signatures = new SignatureVerifier(cfg, deps.fetch, store, now);
  const propertiesCache = new Map<string, { at: number; list: HospitableProperty[] }>();
  const basePath = cfg.baseUrl.pathname.replace(/\/$/, "");
  const base = cfg.baseUrl.toString().replace(/\/$/, "");
  const host = cfg.baseUrl.hostname;
  const clientOf = (conn: Connection) => new HospitableClient({ ...deps, now }, conn);

  async function connectionOf(req: Request): Promise<Connection> {
    const m = /^Bearer (\S{16,2048})$/.exec(req.headers.get("authorization") ?? "");
    const conn = m ? await store.connectionByTokenHash(sha256(m[1])) : null;
    if (!conn || conn.pendingUntil !== undefined) throw new AdapterError("unauthorized", "Unknown or revoked connection token.");
    return conn;
  }

  /**
   * A Hospitable refusal on a read, in stay/1's words. 403 is access that no longer covers the call (a scope taken
   * away, or a token's IP allowlist): the business must look at the connection. 404 is a property that is gone.
   */
  const upstream = (e: unknown) => {
    if (!(e instanceof HospitableError)) return e;
    if (e.status === 403) return new AdapterError("unauthorized", "Hospitable refused this access (403): check its scopes and IP allowlist in Hospitable, or connect the account again.");
    if (e.status === 404) return new AdapterError("not_found", "Hospitable no longer has this property.");
    return new AdapterError("upstream_unavailable", `Hospitable refused the request (${e.status}).`);
  };

  /**
   * The properties a connection offers, by name: the ones the business chose, else every property Hospitable marks
   * `listed`; always only those with an id stay/1 accepts and a guest capacity.
   */
  function offered(all: HospitableProperty[], propertyIds: string[]) {
    const chosen = propertyIds.length ? all.filter((p) => propertyIds.includes(p.id.toLowerCase())) : all.filter((p) => p.listed === true);
    // By name, then id, compared by code point: the same order (and the same first 50) on every machine.
    const key = (p: HospitableProperty) => `${toUnit(p).name}\u0000${p.id}`;
    return chosen.filter(offerable).sort((a, b) => (key(a) < key(b) ? -1 : key(a) > key(b) ? 1 : 0));
  }

  async function propertiesOf(conn: Connection, fresh = false): Promise<HospitableProperty[]> {
    const hit = propertiesCache.get(conn.id);
    if (!fresh && hit && now() - hit.at < PROPERTIES_TTL_MS) return hit.list;
    const list = offered(await clientOf(conn).properties(), conn.propertyIds).slice(0, MAX_UNITS);
    // Oldest out first: the cache never holds more than MAX_CACHED connections.
    propertiesCache.delete(conn.id);
    if (propertiesCache.size >= MAX_CACHED) propertiesCache.delete(propertiesCache.keys().next().value!);
    propertiesCache.set(conn.id, { at: now(), list });
    return list;
  }

  async function propertyOf(conn: Connection, unit: unknown): Promise<HospitableProperty> {
    if (typeof unit !== "string" || !UNIT_ID.test(unit)) throw bad("unit must be a unit id from /v1/units.");
    const p = (await propertiesOf(conn)).find((x) => x.id === unit);
    if (!p) throw new AdapterError("not_found", "No such unit on this connection.");
    return p;
  }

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

  const labelOf = (count: number) => `Hospitable: ${count} propert${count === 1 ? "y" : "ies"}`;

  // ---------- handlers ----------

  async function status(conn: Connection) {
    const list = await propertiesOf(conn, true).catch((e) => Promise.reject(upstream(e)));
    return json(200, { ok: true, label: labelOf(list.length), units: list.length, billing: { state: "free" } });
  }

  async function units(conn: Connection) {
    const list = await propertiesOf(conn).catch((e) => Promise.reject(upstream(e)));
    return json(200, { units: list.map(toUnit) });
  }

  async function calendar(conn: Connection, url: URL) {
    const unit = url.searchParams.get("unit");
    const from = url.searchParams.get("from") ?? "";
    const to = url.searchParams.get("to") ?? "";
    if (!DATE.test(from) || !DATE.test(to) || Number.isNaN(dayNo(from)) || Number.isNaN(dayNo(to))) throw bad("from and to must be YYYY-MM-DD.");
    if (dayNo(to) < dayNo(from)) throw bad("to must not be before from.");
    if (dayNo(to) - dayNo(from) + 1 > 62) throw bad("At most 62 days.");
    try {
      const p = await propertyOf(conn, unit);
      const raw = await clientOf(conn).calendar(p.id, from, to);
      const currency = calendarCurrency(raw, p);
      if (!currency) throw new AdapterError("upstream_unavailable", "Hospitable gave no currency for this property.");
      return json(200, { unit: p.id, currency, minor_unit: true, days: calendarDays(raw, from, to, currency) });
    } catch (e) {
      throw upstream(e);
    }
  }

  async function quote(conn: Connection, body: Record<string, unknown>) {
    const client = clientOf(conn);
    const s = stayOf(body);
    const p = await propertyOf(conn, body.unit).catch((e) => Promise.reject(upstream(e)));
    const unit = p.id;
    const guests = s.adults + s.children;
    const generated = now();
    const baseOffer = {
      kind: "verified_stay_offer",
      protocol_version: "0.1",
      canonical_domain: host,
      node_id: cfg.listingId,
      generated_at: isoSeconds(generated),
      valid_until: isoSeconds(generated + OFFER_MINUTES * 60_000),
      request: { check_in: s.check_in, check_out: s.check_out, guests, unit, adults: s.adults, children: s.children },
      property: { property_id: unit, name: toUnit(p).name },
    };
    const sign = (offer: Record<string, unknown>) => ({ kind: "signed_verified_stay_offer", protocol_version: "0.1", offer, signature: { jws: signJws(offer, cfg.signingKey, cfg.publicKey.kid!) } });
    const unknown = (reason: string) => json(200, { state: "unknown", reason });

    // The calendar first: booked nights, a minimum stay and a day closed to arrival or departure make the stay
    // unavailable (BizPlug treats them as advice, so the quote must say so), and it gives nearby dates to suggest.
    const today = Math.floor(now() / 86_400_000);
    const ci = dayNo(s.check_in);
    const co = dayNo(s.check_out);
    // A week either side when that fits in one call of 62 days, else the stay itself in calls of 62 days at once.
    // Always from the day of arrival (it may be yesterday in UTC for a home west of it) to the day of departure.
    const from = Math.min(ci, Math.max(today, ci - 7));
    const wide = co - from + 1 <= CALENDAR_DAYS;
    const first = wide ? from : ci;
    const last = wide ? Math.min(co + 7, from + CALENDAR_DAYS - 1) : co;
    const calls: Promise<HospitableDay[]>[] = [];
    for (let a = first; a <= last; a += CALENDAR_DAYS) calls.push(client.calendar(unit, isoDay(a), isoDay(Math.min(a + CALENDAR_DAYS - 1, last))));
    let raw: HospitableDay[];
    try {
      raw = (await Promise.all(calls)).flat();
    } catch (e) {
      throw upstream(e);
    }
    const days = daysByDate(raw);
    const max = maxGuests(p);
    const tooMany = max !== null && guests > max;
    // A night Hospitable did not answer for is not known to be taken: the adapter cannot say.
    if (!tooMany && !covered(days, s.check_in, s.check_out)) return unknown("Hospitable's calendar did not cover every day of this stay.");
    const problem = stayProblem(days, s.check_in, s.check_out, guests, max);
    if (problem)
      return json(200, {
        state: "unavailable",
        offer: sign({ ...baseOffer, availability: { available: false, reason: problem }, booking: { checkout: CHECKOUT }, agent_permission: { may_quote_as_official_direct_offer: true } }),
        alternatives: alternatives(days, s.check_in, s.check_out, guests, max, today),
      });

    let data: unknown;
    try {
      data = await client.quote(unit, s.check_in, s.check_out, s.adults, s.children);
    } catch (e) {
      // Hospitable does not document why it refuses a quote (its 400 and 404 answers are not published), so a refusal
      // is never read as "taken": the adapter cannot say.
      if (e instanceof HospitableError) return unknown(`Hospitable did not quote this stay (${e.status}).`);
      throw e;
    }
    const parsed = parseQuote(data);
    if (!parsed.ok) return unknown(`Hospitable's quote could not be read: ${parsed.reason}.`);
    const q = parsed.quote;
    // The calendar's prices and the quote must be in one currency. Never a total in another one.
    const currency = calendarCurrency(raw, p);
    if (currency && q.currency !== currency) return unknown(`Hospitable quoted in ${q.currency}, the calendar is in ${currency}.`);
    const target = bookingTarget(q.bookingUrl);
    if (!target) return unknown("Hospitable's quote had no booking link this adapter forwards to.");

    const offerId = randomUUID();
    const offer = {
      ...baseOffer,
      offer_id: offerId,
      availability: { available: true },
      price: { currency: q.currency, agent_total: q.total, minor_unit: true, exact: true, adjustments: q.adjustments },
      rules: rulesOf(p),
      booking: { checkout: CHECKOUT, direct_booking_url: `${base}/go/${offerId}` },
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
      quoteId: q.quoteId,
      total: q.total,
      currency: q.currency,
      validUntil: generated + OFFER_MINUTES * 60_000,
      checkout: CHECKOUT,
      bookingUrl: target,
      expiresAt: generated + 24 * 3600_000,
    };
    await store.putOffer(record);
    return json(200, { state: "quoteable", offer: sign(offer) });
  }

  /** stay/1 §7.1 for `partner_link`: the link of a quote this adapter signed. Nothing is held or requested here. */
  async function book(conn: Connection, body: Record<string, unknown>) {
    if (body.method !== "partner_link") throw bad("This adapter books with partner_link only: Hospitable takes the booking and the payment.");
    const s = stayOf(body);
    const v = verifyJws(body.offer, { keys: [cfg.publicKey] });
    if (!v.ok || typeof v.payload.offer_id !== "string") throw bad("offer is not a quote this adapter signed.");
    const o = await store.offer(v.payload.offer_id);
    if (!o || o.connectionId !== conn.id) throw bad("offer is not a quote for this connection.");
    if (o.validUntil <= now()) throw bad("The quote has expired; ask for a new one.");
    if (o.unit !== body.unit || o.checkIn !== s.check_in || o.checkOut !== s.check_out || o.adults !== s.adults || o.children !== s.children) throw bad("The stay is not the one quoted.");
    return json(200, { state: "redirect", url: `${base}/go/${o.id}` });
  }

  /** Hospitable's booking link, when it is https on a host this adapter forwards to (README: HOSPITABLE_BOOKING_HOSTS). */
  function bookingTarget(link: string | null | undefined): string | null {
    try {
      const u = new URL(String(link ?? ""));
      return u.protocol === "https:" && !u.username && !u.password && !u.port && cfg.bookingHosts.includes(u.hostname) ? u.toString() : null;
    } catch {
      return null;
    }
  }

  /** Only to Hospitable's booking flow for a quote this adapter signed; nothing in the request decides where. */
  async function goTo(offerId: string) {
    const o = await store.offer(offerId);
    const conn = o?.bookingUrl ? await store.connection(o.connectionId) : null;
    const target = conn && conn.pendingUntil === undefined ? bookingTarget(o?.bookingUrl) : null;
    if (!target) return page(404, "This booking link has expired. Ask for the price again.");
    return new Response(null, { status: 302, headers: { location: target, "cache-control": "no-store", "referrer-policy": "no-referrer" } });
  }

  // ---------- connecting ----------

  /** Checks new access with Hospitable and keeps the connection, unreachable until `finish` hands out its token. */
  async function prepare(conn: Connection): Promise<string> {
    await store.putConnection(conn);
    try {
      let all: HospitableProperty[];
      try {
        all = await clientOf(conn).properties();
      } catch (e) {
        if (e instanceof AdapterError && e.code === "unauthorized") throw bad("Hospitable refused this access.");
        if (e instanceof HospitableError) throw bad(`Hospitable refused to list this account's properties (${e.status}); the access needs the property:read scope.`);
        throw e;
      }
      const missing = conn.propertyIds.filter((id) => !all.some((p) => p.id.toLowerCase() === id));
      if (missing.length) throw bad(`Hospitable has no property ${missing.join(", ")} among this account's first 1,000.`);
      const list = offered(all, conn.propertyIds);
      const left = conn.propertyIds.filter((id) => !list.some((p) => p.id.toLowerCase() === id));
      if (left.length) throw bad(`These properties have no guest capacity set in Hospitable, so they cannot be offered: ${left.join(", ")}.`);
      if (!list.length) throw bad("This Hospitable account has no listed property with a guest capacity.");
      const label = `${labelOf(Math.min(list.length, MAX_UNITS))}${list.length > MAX_UNITS ? ` (first ${MAX_UNITS} offered)` : ""}`;
      await store.updateConnection(conn.id, { label });
      return label;
    } catch (e) {
      await store.deleteConnection(conn.id);
      throw e;
    }
  }

  async function finish(connectionId: string, label: string) {
    if (!(await store.connection(connectionId))) throw bad("The connection took too long to complete; connect again.");
    const connectionToken = `hsp_${randomBytes(32).toString("base64url")}`;
    await store.updateConnection(connectionId, { tokenHash: sha256(connectionToken), pendingUntil: undefined });
    return json(200, { connection_token: connectionToken, label });
  }

  /** stay/1 §10, `fields`: a Personal Access Token the host made in Hospitable. */
  async function connectFields(body: Record<string, unknown>) {
    const f = body.fields as Record<string, unknown> | undefined;
    if (!f || typeof f !== "object" || Array.isArray(f)) throw bad("fields is required.");
    const token = typeof f.access_token === "string" ? f.access_token.trim() : "";
    if (!token || token.length > 4096 || /\s/.test(token)) throw bad("A Hospitable access token is required.");
    const propertyIds = typeof f.property_ids === "string" ? [...new Set(f.property_ids.split(/[\s,]+/).filter(Boolean).map((x) => x.toLowerCase()))] : [];
    if (propertyIds.some((x) => !UUID.test(x)) || propertyIds.length > MAX_UNITS) throw bad(`property_ids must be up to ${MAX_UNITS} Hospitable property ids, separated by commas.`);
    const id = randomUUID();
    const conn: Connection = { id, tokenHash: `pending-${id}`, auth: { kind: "pat", token: seal(token, cfg.sealKey) }, propertyIds, label: "Hospitable", createdAt: new Date(now()).toISOString(), pendingUntil: now() + CODE_MS };
    return finish(id, await prepare(conn));
  }

  /** stay/1 §10, `redirect`, step 1: BizPlug sent the business's browser here. On to Hospitable's sign-in. */
  async function connectStart(url: URL) {
    const oauth = cfg.oauth!;
    const state = url.searchParams.get("state") ?? "";
    const returnUrl = url.searchParams.get("return_url") ?? "";
    const checked = await signatures.connectState(state, returnUrl);
    const invalid = "This connection link is not valid, has expired or was already opened. Start again from Integrations in your BizPlug portal.";
    if (!checked) return page(400, invalid);
    // One attempt per state: opening the link again starts nothing new.
    if (!(await store.rememberJti(`state:${sha256(state)}`, checked.expiresAt))) return page(400, invalid);
    const id = randomBytes(24).toString("base64url");
    const browser = randomBytes(24).toString("base64url");
    await store.putAttempt({ id, browserHash: sha256(browser), bizplugState: state, returnUrl, expiresAt: checked.expiresAt });
    const to = new URL(oauth.authorizeUrl);
    to.searchParams.set("client_id", oauth.clientId);
    to.searchParams.set("response_type", "code");
    to.searchParams.set("state", id);
    const maxAge = Math.max(1, Math.floor((checked.expiresAt - now()) / 1000));
    return new Response(null, {
      status: 302,
      headers: { location: to.toString(), "cache-control": "no-store", "referrer-policy": "no-referrer", "set-cookie": `${COOKIE}_${id}=${browser}; Max-Age=${maxAge}; Path=${basePath || "/"}; HttpOnly; Secure; SameSite=Lax` },
    });
  }

  /** Step 3: Hospitable sent the browser back with its code. Exchange it, then back to BizPlug with a code of our own. */
  async function connectCallback(req: Request, url: URL) {
    const attemptId = url.searchParams.get("state") ?? "";
    const hospitableCode = url.searchParams.get("code") ?? "";
    // Hospitable's own "Get started" button arrives with a code and no state: there is no BizPlug plug-in to connect it to.
    if (!attemptId) return page(400, "To connect Hospitable to your plug-in, start from Integrations in your BizPlug portal.");
    if (!hospitableCode || hospitableCode.length > 4096 || attemptId.length > 200) return page(400, "Hospitable did not authorize the connection. Start again from Integrations in your BizPlug portal.");
    // Each attempt has a cookie of its own name, so two tabs connecting at once do not undo each other.
    const cookie = /^[A-Za-z0-9_-]{16,64}$/.test(attemptId) ? (new RegExp(`(?:^|;\\s*)${COOKIE}_${attemptId}=([A-Za-z0-9_-]{16,128})(?:;|$)`).exec(req.headers.get("cookie") ?? "")?.[1] ?? "") : "";
    const code = randomBytes(32).toString("base64url");
    const connectionId = randomUUID();
    const attempt = await store.claimAttempt(attemptId, { codeHash: sha256(code), codeIssuedAt: now(), connectionId });
    const again = "This connection attempt has expired or was already used. Start again from Integrations in your BizPlug portal.";
    // The browser that comes back must be the one that started, so a link made by someone else connects nothing.
    if (!attempt || !cookie || !same(sha256(cookie), attempt.browserHash)) return page(400, again);
    try {
      let tokens;
      try {
        tokens = await requestTokens(deps.fetch, cfg, { code: hospitableCode });
      } catch (e) {
        if (e instanceof HospitableError) throw bad("Hospitable refused the authorization code.");
        throw e;
      }
      await prepare({ id: connectionId, tokenHash: `pending-${connectionId}`, auth: oauthAuth(tokens, cfg.sealKey, now()), propertyIds: [], label: "Hospitable", createdAt: new Date(now()).toISOString(), pendingUntil: now() + CODE_MS });
    } catch (e) {
      await store.takeAttemptByCode(sha256(code));
      return page(e instanceof AdapterError && e.code === "invalid_request" ? 400 : 502, `${e instanceof AdapterError ? e.message : "The connection could not be completed."} Start again from Integrations in your BizPlug portal.`);
    }
    const back = new URL(attempt.returnUrl);
    back.searchParams.set("state", attempt.bizplugState);
    back.searchParams.set("code", code);
    return new Response(null, { status: 302, headers: { location: back.toString(), "cache-control": "no-store", "referrer-policy": "no-referrer", "set-cookie": `${COOKIE}_${attemptId}=; Max-Age=0; Path=${basePath || "/"}; HttpOnly; Secure; SameSite=Lax` } });
  }

  /** Step 4: BizPlug exchanges our one-time code for the connection token. */
  async function connectToken(body: Record<string, unknown>) {
    const { code, state } = body;
    if (typeof code !== "string" || !code || code.length > 512 || typeof state !== "string" || !state) throw bad("code and state are required.");
    const attempt = await store.takeAttemptByCode(sha256(code));
    const conn = attempt?.connectionId ? await store.connection(attempt.connectionId) : null;
    const good = attempt && conn && conn.pendingUntil !== undefined && same(sha256(state), sha256(attempt.bizplugState)) && attempt.codeIssuedAt !== undefined && now() - attempt.codeIssuedAt < CODE_MS;
    if (!good) {
      if (attempt?.connectionId) await store.deleteConnection(attempt.connectionId);
      throw bad("The code is unknown, used or expired; connect again.");
    }
    return finish(conn.id, conn.label);
  }

  // ---------- routing ----------

  return async function handle(req: Request): Promise<Response> {
    try {
      const incoming = new URL(req.url);
      // The URL BizPlug called: this adapter's public origin, with the path and query as received.
      const url = new URL(incoming.pathname + incoming.search, cfg.baseUrl.origin);
      const inBase = !basePath || url.pathname === basePath || url.pathname.startsWith(`${basePath}/`);
      const path = inBase ? url.pathname.slice(basePath.length) || "/" : "";
      const m = req.method;
      if (!inBase) throw new AdapterError("not_found", "Not a stay/1 call.");
      if (m === "GET" && path === "/.well-known/jwks.json") return json(200, { keys: [cfg.publicKey] }, { "cache-control": "public, max-age=3600" });
      const go = /^\/go\/([0-9a-f-]{36})$/.exec(path);
      if (m === "GET" && go) return await goTo(go[1]);
      if (cfg.oauth && m === "GET" && path === "/connect") return await connectStart(url);
      if (cfg.oauth && m === "GET" && path === "/oauth/callback") return await connectCallback(req, url);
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
      if (signed || cfg.requireSignedReads) await signatures.verify(m, url, req.headers.get("bizplug-signature"), raw);

      if (path === "/v1/connect" && m === "POST") {
        if (cfg.oauth) throw new AdapterError("not_found", "This adapter connects with Hospitable's sign-in, not a form.");
        return await connectFields(body);
      }
      if (path === "/v1/connect/token" && m === "POST") {
        if (!cfg.oauth) throw new AdapterError("not_found", "This adapter connects with a form, not a redirect.");
        return await connectToken(body);
      }
      const conn = await connectionOf(req);
      if (path === "/v1/connect" && m === "DELETE") {
        await store.deleteConnection(conn.id);
        propertiesCache.delete(conn.id);
        return json(200, { ok: true });
      }
      if (path === "/v1/status" && m === "GET") return await status(conn);
      if (path === "/v1/units" && m === "GET") return await units(conn);
      if (path === "/v1/calendar" && m === "GET") return await calendar(conn, url);
      if (path === "/v1/quote" && m === "POST") return await quote(conn, body);
      if (path === "/v1/book" && m === "POST") return await book(conn, body);
      throw new AdapterError("not_found", "Not a stay/1 call.");
    } catch (e) {
      if (e instanceof AdapterError) return errorResponse(e);
      // Never the error's text: it may carry one of Hospitable's answers.
      console.error("bizplug-hospitable: unexpected error", e instanceof Error ? e.name : typeof e);
      return errorResponse(new AdapterError("upstream_unavailable", "The adapter could not answer."));
    }
  };
}
