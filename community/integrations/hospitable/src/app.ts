/**
 * The stay/1 adapter for Hospitable (integrations/stay-1.md and stay-1.openapi.json in msg2ai/bizplug-plugins).
 *
 * It keeps no connection and no quote: a connection travels sealed in its own token, a quote in its signed offer and
 * a booking link in the link itself (../kit). A business that connects with a Personal Access Token leaves nothing
 * here. One that signs in to Hospitable leaves one thing: the access and refresh tokens Hospitable issued, which it
 * replaces at every renewal. They are kept sealed in the store under the connection's id, and forgotten when the
 * business disconnects. `createHospitable` builds a fetch-style handler; server.ts runs it on node:http.
 */
import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import { AdapterError, b64u, bad, cap, createKit, createStayApp, json, page, type AdapterModule, type Conn, type Env, type FetchLike, type Kv } from "../../kit/src/index.ts";
import { loadConfig, type OAuthClient } from "./config.ts";
import { HospitableClient, HospitableError, requestTokens, savedTokens, type Access, type HospitableDay, type HospitableDeps, type HospitableProperty, type SavedTokens } from "./hospitable.ts";
import { alternatives, calendarCurrency, calendarDays, covered, DATE, dayNo, daysByDate, isoDay, isoSeconds, maxGuests, offerable, parseQuote, rulesOf, stayProblem, toUnit, UNIT_ID } from "./mapping.ts";

/**
 * A connection, as its token carries it: sealed inside the connection token BizPlug holds, and kept nowhere else.
 * `propertyIds` are the Hospitable properties it offers; empty is every listed property of the account.
 */
export type Connection =
  /** Made with the form: the business's Personal Access Token itself. */
  | { kind: "pat"; token: string; propertyIds: string[] }
  /** Made by signing in to Hospitable: nothing secret. Its tokens are in the store, under the connection's id. */
  | { kind: "oauth"; propertyIds: string[] };
type Connected = Conn<Connection>;

export type Deps = {
  store?: Kv;
  fetch?: FetchLike;
  now?: () => number;
  deadlines?: { read: number; write: number };
  /** How a renewal waits for another instance's (tests). Left out: a timer. */
  sleep?: (ms: number) => Promise<void>;
};

const OFFER_MINUTES = 10;
/** A booking link forwards for this long after its quote, so it still answers after the 10-minute offer. */
const LINK_MS = 24 * 3600_000;
const PROPERTIES_TTL_MS = 5 * 60_000;
const MAX_UNITS = 50;
const MAX_CACHED = 2_000;
const CALENDAR_DAYS = 62;
/** stay/1 §10: a one-time code is good for 10 minutes. */
const CODE_MS = 10 * 60_000;
/** Tokens of a sign-in BizPlug has not exchanged the code for yet are kept this long: the code's time and a little. */
const PENDING_MS = CODE_MS + 60_000;
/**
 * The tokens of a connection made by signing in are kept this long after they were last written, and every renewal
 * writes them again. Hospitable's refresh tokens end after 90 days, so what runs out here could renew nothing any
 * more: tokens nobody uses, or that a failed disconnection left behind, do not stay for good.
 */
const TOKENS_MS = 100 * 86_400_000;
const COOKIE = "bizplug_connect";
const ATTEMPT_ID = /^[A-Za-z0-9_-]{16,64}$/;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
/** Hospitable takes the booking and the payment in its own booking flow, opened from the quote's link. */
const CHECKOUT = ["partner_link"];

const sha256 = (s: string) => createHash("sha256").update(s).digest("base64url");
const int = (v: unknown, min: number, max: number) => Number.isInteger(v) && (v as number) >= min && (v as number) <= max;
const same = (a: string, b: string) => a.length === b.length && timingSafeEqual(Buffer.from(a), Buffer.from(b));
/** A few of many, for a message that must stay short: "a, b, c, d, e and 12 more". */
const some = (ids: string[]) => (ids.length <= 5 ? ids.join(", ") : `${ids.slice(0, 5).join(", ")} and ${ids.length - 5} more`);

/** A sign-in on its way: which browser started it, and where BizPlug wants it back. */
type Attempt = { browserHash: string; state: string; returnUrl: string; expiresAt: number };
/** What a one-time code stands for: a connection made by a sign-in, until BizPlug exchanges the code. */
type Handover = { id: string; label: string; stateHash: string; at: number };

export function createHospitable(env: Env, deps: Deps = {}) {
  const cfg = loadConfig(env);
  const kit = createKit<Connection>(cfg, deps);
  const { now } = kit;
  // Hospitable replaces a connection's tokens at every renewal. Kept in memory, a restart would end every connection
  // made by signing in.
  if (cfg.oauth && !cfg.local && !kit.store.durable)
    throw new Error(
      "HOSPITABLE_CLIENT_ID is set, so businesses sign in to Hospitable and its renewed tokens must survive a restart: set STORE_URL=file:./data/adapters.db for one machine, or a redis:// or mongodb:// address for several (kit/README.md: The store)",
    );
  const basePath = cfg.baseUrl.pathname.replace(/\/$/, "");
  const propertiesCache = new Map<string, { at: number; list: HospitableProperty[] }>();

  /** A JSON value kept sealed in the store, or null when it is not there, its time is up or it does not open. */
  async function kept<V>(key: string): Promise<V | null> {
    const text = await kit.secrets.get(key);
    if (text === null) return null;
    try {
      return JSON.parse(text) as V;
    } catch {
      return null;
    }
  }
  const keep = (key: string, value: unknown, ttlMs?: number) => kit.secrets.set(key, JSON.stringify(value), ttlMs);

  /**
   * The tokens of the connections made by signing in: one entry per connection, sealed for its own key, so a copy of
   * the store opens nothing. Written again at every renewal, by one instance at a time, and gone TOKENS_MS after
   * the last time they were written.
   */
  const tokensKey = (connectionId: string) => `oauth:${connectionId}`;
  const tokens = {
    read: (connectionId: string) => kept<SavedTokens>(tokensKey(connectionId)),
    write: (connectionId: string, saved: SavedTokens, ttlMs = TOKENS_MS) => keep(tokensKey(connectionId), saved, ttlMs),
    claim: (connectionId: string, ms: number) => kit.store.add(`renewing:${connectionId}`, "1", ms),
    release: (connectionId: string) => kit.store.delete(`renewing:${connectionId}`),
    forget: (connectionId: string) => kit.store.delete(tokensKey(connectionId)),
    // The kit notes a disconnection before `disconnected` runs. Asked of the store itself, not of this process's memory.
    ended: (connectionId: string) => kit.revoked(connectionId, { fresh: true }),
  };
  const hospitableDeps: HospitableDeps = { api: cfg.hospitableApi, fetch: kit.fetch, now, oauth: cfg.oauth, tokens, renewing: new Map(), ...(deps.sleep ? { sleep: deps.sleep } : {}) };
  const clientOf = (conn: Connected) => new HospitableClient(hospitableDeps, conn.kind === "pat" ? { token: conn.token } : { connectionId: conn.id });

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

  async function propertiesOf(conn: Connected, fresh = false): Promise<HospitableProperty[]> {
    const hit = propertiesCache.get(conn.id);
    if (!fresh && hit && now() - hit.at < PROPERTIES_TTL_MS) return hit.list;
    const list = offered(await clientOf(conn).properties(), conn.propertyIds).slice(0, MAX_UNITS);
    // Oldest out first: the cache never holds more than MAX_CACHED connections.
    propertiesCache.delete(conn.id);
    if (propertiesCache.size >= MAX_CACHED) propertiesCache.delete(propertiesCache.keys().next().value!);
    propertiesCache.set(conn.id, { at: now(), list });
    return list;
  }

  async function propertyOf(conn: Connected, unit: unknown): Promise<HospitableProperty> {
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

  async function status(conn: Connected) {
    const list = await propertiesOf(conn, true).catch((e) => Promise.reject(upstream(e)));
    return json(200, { ok: true, label: labelOf(list.length), units: list.length, billing: { state: "free" } });
  }

  async function units(conn: Connected) {
    const list = await propertiesOf(conn).catch((e) => Promise.reject(upstream(e)));
    return json(200, { units: list.map(toUnit) });
  }

  async function calendar(conn: Connected, url: URL) {
    const unit = url.searchParams.get("unit");
    const from = url.searchParams.get("from") ?? "";
    const to = url.searchParams.get("to") ?? "";
    if (!DATE.test(from) || !DATE.test(to) || Number.isNaN(dayNo(from)) || Number.isNaN(dayNo(to))) throw bad("from and to must be YYYY-MM-DD.");
    if (dayNo(to) < dayNo(from)) throw bad("to must not be before from.");
    if (dayNo(to) - dayNo(from) + 1 > CALENDAR_DAYS) throw bad("At most 62 days.");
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

  async function quote(conn: Connected, body: Record<string, unknown>) {
    const client = clientOf(conn);
    const s = stayOf(body);
    const p = await propertyOf(conn, body.unit).catch((e) => Promise.reject(upstream(e)));
    const unit = p.id;
    const guests = s.adults + s.children;
    const generated = now();
    const baseOffer = {
      kind: "verified_stay_offer",
      protocol_version: "0.1",
      canonical_domain: kit.host,
      node_id: cfg.listingId,
      generated_at: isoSeconds(generated),
      valid_until: isoSeconds(generated + OFFER_MINUTES * 60_000),
      request: { check_in: s.check_in, check_out: s.check_out, guests, unit, adults: s.adults, children: s.children },
      property: { property_id: unit, name: toUnit(p).name },
    };
    const sign = kit.offers.sign;
    const unknown = (reason: string) => json(200, { state: "unknown", reason: cap(reason, 200) });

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

    // Nothing about this quote is written anywhere. Its id carries the connection it was made for, sealed, and the
    // booking link carries Hospitable's own link: whichever instance is asked to book it, or to forward the guest, can.
    const offer = {
      ...baseOffer,
      offer_id: kit.offers.id(conn),
      availability: { available: true },
      price: { currency: q.currency, agent_total: q.total, minor_unit: true, exact: true, adjustments: q.adjustments },
      rules: rulesOf(p),
      booking: { checkout: CHECKOUT, direct_booking_url: kit.links.mint(conn, target, generated + LINK_MS) },
      agent_permission: { may_quote_as_official_direct_offer: true },
    };
    return json(200, { state: "quoteable", offer: sign(offer) });
  }

  /** stay/1 §7.1 for `partner_link`: the link of a quote this adapter signed. Nothing is held or requested here. */
  async function book(conn: Connected, body: Record<string, unknown>) {
    if (body.method !== "partner_link") throw bad("This adapter books with partner_link only: Hospitable takes the booking and the payment.");
    const s = stayOf(body);
    // Throws unless the offer carries this adapter's signature and was made for this very connection.
    const { offer } = kit.offers.read(conn, body.offer);
    const link = (offer.booking as { direct_booking_url?: unknown } | undefined)?.direct_booking_url;
    if (kit.offers.validUntil(offer) <= now() || typeof link !== "string") throw bad("The quote has expired; ask for a new one.");
    if (!kit.offers.sameStay(offer, { unit: body.unit, ...s })) throw bad("The stay is not the one quoted.");
    return json(200, { state: "redirect", url: link });
  }

  /** A host this adapter forwards a guest to (README: HOSPITABLE_BOOKING_HOSTS). */
  const forwardsTo = (target: URL) => cfg.bookingHosts.includes(target.hostname);

  /** Hospitable's booking link, when it is https on a host this adapter forwards to. */
  function bookingTarget(link: string | null | undefined): string | null {
    try {
      const u = new URL(String(link ?? ""));
      return u.protocol === "https:" && !u.username && !u.password && !u.port && forwardsTo(u) ? u.toString() : null;
    } catch {
      return null;
    }
  }

  // ---------- connecting ----------

  /** Checks new access with Hospitable before anything is handed out: it must list properties, and leave some to offer. */
  async function prepare(access: Access, propertyIds: string[]): Promise<string> {
    let all: HospitableProperty[];
    try {
      all = await new HospitableClient(hospitableDeps, access).properties();
    } catch (e) {
      if (e instanceof AdapterError && e.code === "unauthorized") throw bad("Hospitable refused this access.");
      if (e instanceof HospitableError) throw bad(`Hospitable refused to list this account's properties (${e.status}); the access needs the property:read scope.`);
      throw e;
    }
    const missing = propertyIds.filter((id) => !all.some((p) => p.id.toLowerCase() === id));
    if (missing.length) throw bad(`Hospitable has no property ${some(missing)} among this account's first 1,000.`);
    const list = offered(all, propertyIds);
    const left = propertyIds.filter((id) => !list.some((p) => p.id.toLowerCase() === id));
    if (left.length) throw bad(`These properties have no guest capacity set in Hospitable, so they cannot be offered: ${some(left)}.`);
    if (!list.length) throw bad("This Hospitable account has no listed property with a guest capacity.");
    return `${labelOf(Math.min(list.length, MAX_UNITS))}${list.length > MAX_UNITS ? ` (first ${MAX_UNITS} offered)` : ""}`;
  }

  /** stay/1 §10, `fields`: a Personal Access Token the host made in Hospitable. */
  async function connect(body: Record<string, unknown>) {
    const f = body.fields as Record<string, unknown> | undefined;
    if (!f || typeof f !== "object" || Array.isArray(f)) throw bad("fields is required.");
    const token = typeof f.access_token === "string" ? f.access_token.trim() : "";
    if (!token || token.length > 4096) throw bad("A Hospitable access token is required.");
    const propertyIds = typeof f.property_ids === "string" ? [...new Set(f.property_ids.split(/[\s,]+/).filter(Boolean).map((x) => x.toLowerCase()))] : [];
    if (propertyIds.some((x) => !UUID.test(x)) || propertyIds.length > MAX_UNITS) throw bad(`property_ids must be up to ${MAX_UNITS} Hospitable property ids, separated by commas.`);
    const label = await prepare({ token }, propertyIds);
    // The connection is the token: the access token and the chosen properties sealed with this adapter's key, and no
    // copy kept. A token that never reaches BizPlug is simply never used.
    return json(200, { connection_token: kit.tokens.issue({ id: kit.tokens.newId(), kind: "pat", token, propertyIds }), label });
  }

  const cookieOf = (attemptId: string, value: string, maxAge: number) => `${COOKIE}_${attemptId}=${value}; Max-Age=${maxAge}; Path=${basePath || "/"}; HttpOnly; Secure; SameSite=Lax`;

  /** stay/1 §10, `redirect`, step 1: BizPlug sent the business's browser here. On to Hospitable's sign-in. */
  async function connectStart(oauth: OAuthClient, url: URL) {
    const state = url.searchParams.get("state") ?? "";
    const returnUrl = url.searchParams.get("return_url") ?? "";
    const checked = await kit.signatures.connectState(state, returnUrl);
    const invalid = "This connection link is not valid, has expired or was already opened. Start again from Integrations in your BizPlug portal.";
    if (!checked) return page(400, invalid);
    const life = checked.expiresAt - now();
    // One attempt per state: opening the link again starts nothing new.
    if (!(await kit.store.add(`state:${sha256(state)}`, "1", life))) return page(400, invalid);
    const id = b64u(randomBytes(24));
    const browser = b64u(randomBytes(24));
    // The attempt waits in the store, sealed, until the browser is back from Hospitable or the state's time is up.
    await keep(`attempt:${id}`, { browserHash: sha256(browser), state, returnUrl, expiresAt: checked.expiresAt } satisfies Attempt, life);
    const to = new URL(oauth.authorizeUrl);
    to.searchParams.set("client_id", oauth.clientId);
    to.searchParams.set("response_type", "code");
    to.searchParams.set("state", id);
    return new Response(null, { status: 302, headers: { location: to.toString(), "cache-control": "no-store", "referrer-policy": "no-referrer", "set-cookie": cookieOf(id, browser, Math.max(1, Math.floor(life / 1000))) } });
  }

  /** Step 3: Hospitable sent the browser back with its code. Exchange it, then back to BizPlug with a code of our own. */
  async function connectCallback(oauth: OAuthClient, req: Request, url: URL) {
    const attemptId = url.searchParams.get("state") ?? "";
    const hospitableCode = url.searchParams.get("code") ?? "";
    // Hospitable's own "Get started" button arrives with a code and no state: there is no BizPlug plug-in to connect it to.
    if (!attemptId) return page(400, "To connect Hospitable to your plug-in, start from Integrations in your BizPlug portal.");
    if (!hospitableCode || hospitableCode.length > 4096 || attemptId.length > 200) return page(400, "Hospitable did not authorize the connection. Start again from Integrations in your BizPlug portal.");
    const again = "This connection attempt has expired or was already used. Start again from Integrations in your BizPlug portal.";
    if (!ATTEMPT_ID.test(attemptId)) return page(400, again);
    // Each attempt has a cookie of its own name, so two tabs connecting at once do not undo each other.
    const cookie = new RegExp(`(?:^|;\\s*)${COOKIE}_${attemptId}=([A-Za-z0-9_-]{16,128})(?:;|$)`).exec(req.headers.get("cookie") ?? "")?.[1] ?? "";
    const attempt = await kept<Attempt>(`attempt:${attemptId}`);
    const left = attempt ? attempt.expiresAt - now() : 0;
    // An attempt is used once: of any number of returns for it, on any instance, one goes on. It is spent whoever returns.
    if (!attempt || left <= 0 || !(await kit.store.add(`returned:${attemptId}`, "1", left))) return page(400, again);
    await kit.store.delete(`attempt:${attemptId}`);
    // The browser that comes back must be the one that started, so a link made by someone else connects nothing.
    if (!cookie || !same(sha256(cookie), attempt.browserHash)) return page(400, again);
    const code = b64u(randomBytes(32));
    let connectionId = "";
    try {
      let issued;
      try {
        issued = await requestTokens(kit.fetch, oauth, { code: hospitableCode });
      } catch (e) {
        if (e instanceof HospitableError) throw bad("Hospitable refused the authorization code.");
        throw e;
      }
      // Checked with the access token just issued, before anything is kept.
      const label = await prepare({ token: issued.access }, []);
      connectionId = kit.tokens.newId();
      // Kept only until BizPlug exchanges the code: a sign-in nobody finishes leaves nothing behind.
      await tokens.write(connectionId, savedTokens(issued, now()), PENDING_MS);
      await keep(`code:${sha256(code)}`, { id: connectionId, label, stateHash: sha256(attempt.state), at: now() } satisfies Handover, CODE_MS);
    } catch (e) {
      if (connectionId) await tokens.forget(connectionId).catch(() => undefined);
      // Never the error's text unless it is this adapter's own: it may carry one of Hospitable's answers.
      if (!(e instanceof AdapterError)) console.error(`${cfg.name}: a sign-in could not be completed`, e instanceof Error ? e.name : typeof e);
      return page(e instanceof AdapterError && e.code === "invalid_request" ? 400 : 502, `${e instanceof AdapterError ? e.message : "The connection could not be completed."} Start again from Integrations in your BizPlug portal.`);
    }
    const back = new URL(attempt.returnUrl);
    back.searchParams.set("state", attempt.state);
    back.searchParams.set("code", code);
    return new Response(null, { status: 302, headers: { location: back.toString(), "cache-control": "no-store", "referrer-policy": "no-referrer", "set-cookie": cookieOf(attemptId, "", 0) } });
  }

  /** Step 4: BizPlug exchanges our one-time code for the connection token. */
  async function connectToken(body: Record<string, unknown>) {
    const { code, state } = body;
    if (typeof code !== "string" || !code || code.length > 512 || typeof state !== "string" || !state) throw bad("code and state are required.");
    const refused = () => bad("The code is unknown, used or expired; connect again.");
    const name = sha256(code);
    const handover = await kept<Handover>(`code:${name}`);
    // A code works once: of any number of calls with it, on any instance, one goes on.
    if (!handover || !(await kit.store.add(`exchanged:${name}`, "1", CODE_MS))) throw refused();
    await kit.store.delete(`code:${name}`);
    // It is for one state, for ten minutes. Spent on anything else, what was kept for it is dropped.
    if (!same(sha256(state), handover.stateHash) || now() - handover.at >= CODE_MS) {
      await tokens.forget(handover.id);
      throw refused();
    }
    const saved = await tokens.read(handover.id);
    if (!saved) throw bad("The connection took too long to complete; connect again.");
    // From here the connection is the business's: its tokens stay until it disconnects, or until they have not
    // been renewed for TOKENS_MS.
    await tokens.write(handover.id, saved);
    return json(200, { connection_token: kit.tokens.issue({ id: handover.id, kind: "oauth", propertyIds: [] }), label: handover.label });
  }

  async function disconnected(conn: Connected) {
    propertiesCache.delete(conn.id);
    if (conn.kind !== "oauth") return;
    // The one thing kept for a connection made by signing in goes with it. The kit has noted the disconnection by
    // now, so a renewal under way on any instance removes what it writes (hospitable.ts). Removing is tried twice:
    // the connection is revoked, so no later call reaches this adapter to try again. If both fail the call fails,
    // so BizPlug tells the business to revoke the access in Hospitable too; what is left is sealed, serves no caller
    // and ends by itself (TOKENS_MS).
    try {
      await tokens.forget(conn.id).catch(() => tokens.forget(conn.id));
    } catch (e) {
      console.error(`${cfg.name}: connection ${conn.id} was disconnected, but its tokens could not be removed from the store (entry oauth:${conn.id}).`, e instanceof Error ? e.name : typeof e);
      throw e;
    }
  }

  // ---------- stay/1 ----------

  const oauth = cfg.oauth;
  const handle = createStayApp<Connection>(kit, {
    // One way of connecting per adapter: Hospitable's sign-in with vendor credentials, the form without.
    ...(oauth
      ? { connectToken, pages: async (req: Request, url: URL, path: string) => (path === "/connect" ? connectStart(oauth, url) : path === "/oauth/callback" ? connectCallback(oauth, req, url) : null) }
      : { connect }),
    disconnected,
    status,
    units,
    calendar,
    quote,
    book,
    // A last look when the guest opens the link: only ever on to a host this adapter forwards to now.
    mayForward: forwardsTo,
    ...(deps.deadlines ? { deadlines: deps.deadlines } : {}),
  });
  const notes = [oauth ? "businesses connect by signing in to Hospitable (HOSPITABLE_CLIENT_ID is set)" : "businesses connect with a Hospitable Personal Access Token (no HOSPITABLE_CLIENT_ID)"];
  // Only on localhost: anywhere else the adapter did not start.
  if (oauth && !kit.store.durable) notes.push("no STORE_URL: a connection made by signing in ends when this process stops");
  return { handle, cfg, kit, notes };
}

/** The adapter as a server runs it, alone or beside others (../kit/src/server.ts). */
export const hospitable: AdapterModule = { id: "hospitable", create: (env, deps) => createHospitable(env, deps) };
