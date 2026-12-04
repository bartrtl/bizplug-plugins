/**
 * Guesty Open API client (https://open-api-docs.guesty.com), and the keeping of its access tokens.
 *
 * Tokens: OAuth2 client credentials at /oauth2/token, scope open-api. A token lives 24 hours and Guesty issues at
 * most five per client id per 24 hours. So a token belongs to the client id and secret it was given for, not to a
 * connection: it is asked for once and kept, sealed in the store that every instance of the adapter shares, used by
 * every connection made with those credentials, reused until 5 minutes before it ends, and renewed by one instance
 * at a time, with one request however many calls wait for it. A 401 that is about the token is retried once with a
 * new token, and never more than once every 10 minutes, so a misbehaving account cannot burn the day's tokens.
 * A process reads the store for a client id once, then uses what it holds until that token ends or is refused.
 *
 * Guesty answers 401 for some business refusals too (a quote for dates the calendar does not allow), so a 401 is
 * treated as a token problem only when its body says so (isTokenError).
 */
import { AdapterError, type FetchLike } from "../../kit/src/index.ts";

export class GuestyError extends Error {
  readonly status: number;
  readonly body: unknown;
  readonly retryAfter: number | undefined;
  constructor(status: number, body: unknown, retryAfter?: number) {
    super(`Guesty answered ${status}`);
    this.status = status;
    this.body = body;
    this.retryAfter = retryAfter;
  }
}

/** Guesty's rate limit (429): it did nothing with the request. */
export class GuestyRateLimited extends AdapterError {
  constructor(retryAfter: number) {
    super("upstream_unavailable", "Guesty's rate limit was reached; try again shortly.", retryAfter);
  }
}

/** A call that failed before anything was sent to Guesty's API: there was no access token to send it with. */
export class NotSent extends AdapterError {}

/** No token is asked for a connection that was disconnected. It says nothing about the client id's other connections. */
class Removed extends AdapterError {
  constructor() {
    super("unauthorized", "This connection was removed.");
  }
}

const REFRESH_EARLY_MS = 5 * 60_000;
const MIN_FORCED_REFRESH_MS = 10 * 60_000;
const READ_TIMEOUT_MS = 7_000;
const WRITE_TIMEOUT_MS = 15_000;
/** How long one instance may take to ask Guesty for a token before another may try. */
const RENEW_CLAIM_MS = 15_000;
/** How long a call waits for another instance's new token before it answers "try again". */
const RENEW_WAIT_MS = 5_000;
const RENEW_POLL_MS = 250;
/** Tokens held in this process, at most. */
const MAX_CACHED = 5_000;
/** A reservation id that fits in a booking id: Guesty's are 24 letters and digits. */
const RESERVATION_ID = /^[A-Za-z0-9_-]{1,40}$/;

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

const retryAfterOf = (res: Response) => {
  const v = res.headers.get("retry-after");
  if (!v) return undefined;
  const n = Number(v);
  if (Number.isFinite(n)) return Math.max(1, Math.ceil(n));
  const at = Date.parse(v);
  return Number.isNaN(at) ? undefined : Math.max(1, Math.ceil((at - Date.now()) / 1000));
};

async function bodyOf(res: Response): Promise<unknown> {
  const text = await res.text();
  try {
    return text ? JSON.parse(text) : null;
  } catch {
    return text.slice(0, 500);
  }
}

/** A 401 caused by the token, not by the request: Guesty's gateway words. [verify] against a real expired token. */
export function isTokenError(body: unknown): boolean {
  const text = JSON.stringify(body ?? "").toLowerCase();
  if (/calendar|availab|night|block|term|listing|quote|reservation/.test(text)) return false;
  return /unauthori[sz]ed|invalid.?token|expired|jwt|access.?token|credentials/.test(text) || text === '""' || text === "null";
}

/** Exchanges a client id and secret for a token. Each call counts against Guesty's five tokens a day. */
export async function requestToken(fetchImpl: FetchLike, tokenUrl: string, clientId: string, clientSecret: string): Promise<{ token: string; expiresIn: number }> {
  let res: Response;
  try {
    res = await fetchImpl(tokenUrl, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded", accept: "application/json" },
      body: new URLSearchParams({ grant_type: "client_credentials", scope: "open-api", client_id: clientId, client_secret: clientSecret }).toString(),
      signal: AbortSignal.timeout(READ_TIMEOUT_MS),
      redirect: "manual",
    });
  } catch {
    throw new AdapterError("upstream_unavailable", "Guesty did not answer.");
  }
  if (res.status === 429) throw new AdapterError("upstream_unavailable", "Guesty's limit of new access tokens for this client id is reached; it resets within 24 hours.", retryAfterOf(res) ?? 3600);
  if (res.status === 400 || res.status === 401 || res.status === 403) throw new GuestyError(res.status, await bodyOf(res));
  if (!res.ok) throw new AdapterError("upstream_unavailable", `Guesty's token service answered ${res.status}.`, retryAfterOf(res));
  const json = (await res.json().catch(() => null)) as { access_token?: string; expires_in?: number } | null;
  if (typeof json?.access_token !== "string" || !json.access_token) throw new AdapterError("upstream_unavailable", "Guesty's token answer had no token.");
  const expiresIn = typeof json.expires_in === "number" && json.expires_in > 0 ? json.expires_in : 86_400;
  return { token: json.access_token, expiresIn };
}

/** An access token as it is kept: the token, when it ends and when Guesty gave it (ms). */
export type Access = { token: string; expiresAt: number; at: number };

/** What the keeping of tokens needs from the store. app.ts gives it: the token sealed, under the credentials' name. */
export type TokenShelf = {
  read(name: string): Promise<Access | null>;
  write(name: string, access: Access, ttlMs: number): Promise<void>;
  /** True for one caller among every instance, for `ms`: the one that may ask Guesty for a token. */
  claim(name: string, ms: number): Promise<boolean>;
  release(name: string): Promise<void>;
  /** The connection was disconnected, as the store says it right now. */
  removed(connectionId: string): Promise<boolean>;
};

/**
 * Whose token, and who asks. `name` stands for the client id and secret: the token is kept under it, so every
 * connection made with the same credentials uses the same one. `id` is the connection that asks.
 */
export type Credentials = { id: string; name: string; clientId: string; clientSecret: string };

export type TokenDeps = {
  tokenUrl: string;
  fetch: FetchLike;
  now: () => number;
  shelf: TokenShelf;
  /** For the log. */
  name: string;
  /** The wait between two looks at the store while another instance renews. Real time unless a test gives its own. */
  sleep?: (ms: number) => Promise<void>;
};

/** The access tokens of every client id this process serves. */
export class GuestyTokens {
  private readonly deps: TokenDeps;
  /** The token each client id last used here, by the credentials' name: no look at the store while it is good. */
  private readonly cache = new Map<string, Access>();
  /** The renewals under way in this process, by the credentials' name and the token that was refused. */
  private readonly renewing = new Map<string, { by: string; done: Promise<Access> }>();

  constructor(deps: TokenDeps) {
    this.deps = deps;
  }

  private usable(a: Access, refused: string | undefined) {
    return a.token !== refused && a.expiresAt - REFRESH_EARLY_MS > this.deps.now();
  }

  /** Holds a token in this process. */
  private hold(name: string, access: Access): Access {
    // Oldest out first: the map never holds more than MAX_CACHED.
    this.cache.delete(name);
    if (this.cache.size >= MAX_CACHED) this.cache.delete(this.cache.keys().next().value!);
    this.cache.set(name, access);
    return access;
  }

  /** Keeps a token Guesty just gave: in this process, and sealed in the store for every instance. */
  private async keep(name: string, access: Access): Promise<Access> {
    this.hold(name, access);
    const ttl = Math.max(1_000, access.expiresAt - this.deps.now());
    for (let tries = 0; tries < 2; tries++) {
      try {
        await this.deps.shelf.write(name, access, ttl);
        return access;
      } catch {
        // Tried once more below.
      }
    }
    // Never the token itself. This process still holds it; another instance will ask Guesty for one of its own.
    console.error(`${this.deps.name}: Guesty's access token could not be written to the store`);
    return access;
  }

  /**
   * A token to call Guesty with: the one kept for these credentials, else a new one from Guesty, kept at once.
   * `refused` is the one Guesty just answered 401 to: another one is needed.
   */
  async token(conn: Credentials, refused?: string): Promise<string> {
    for (;;) {
      const held = this.cache.get(conn.name);
      if (held && this.usable(held, refused)) return held.token;
      // One renewal per client id in this process, however many calls and connections wait for it.
      const key = `${conn.name}|${refused ?? ""}`;
      let running = this.renewing.get(key);
      const anothers = running !== undefined && running.by !== conn.id;
      if (!running) {
        running = { by: conn.id, done: this.renew(conn, refused).finally(() => this.renewing.delete(key)) };
        this.renewing.set(key, running);
      }
      try {
        return (await running.done).token;
      } catch (e) {
        // The renewal was started for another connection, and that one is gone: this one asks for itself.
        if (anothers && e instanceof Removed) continue;
        if (e instanceof AdapterError) throw e;
        // The store did not answer. No new token is asked for without it: that would spend the day's five unseen.
        console.error(`${this.deps.name}: the store failed while Guesty's access token was looked up`, e instanceof Error ? e.name : typeof e);
        throw new AdapterError("upstream_unavailable", "The adapter could not answer.");
      }
    }
  }

  /**
   * A usable token: the one in the store, or a new one from Guesty. Among the instances that share the store one
   * asks at a time, so a token that ends is replaced by one new token, not by one per instance or per connection.
   */
  private async renew(conn: Credentials, refused: string | undefined): Promise<Access> {
    const { shelf } = this.deps;
    const pause = this.deps.sleep ?? sleep;
    // The store first: a process that starts, a business that connects again, or one whose token another instance
    // renewed, finds a good one there and writes nothing.
    const found = await shelf.read(conn.name);
    if (found && this.usable(found, refused)) return this.hold(conn.name, found);
    for (let waited = 0; ; waited += RENEW_POLL_MS) {
      if (await shelf.claim(conn.name, RENEW_CLAIM_MS)) {
        try {
          // Another instance may have renewed it meanwhile.
          const kept = await shelf.read(conn.name);
          if (kept && this.usable(kept, refused)) return this.hold(conn.name, kept);
          return await this.ask(conn, kept, refused);
        } finally {
          await shelf.release(conn.name).catch(() => undefined);
        }
      }
      // Another instance is asking Guesty: wait for what it saves.
      if (waited >= RENEW_WAIT_MS) throw new AdapterError("upstream_unavailable", "Guesty's access for this connection is being renewed; try again shortly.", 5);
      await pause(RENEW_POLL_MS);
      const theirs = await shelf.read(conn.name);
      if (theirs && this.usable(theirs, refused)) return this.hold(conn.name, theirs);
    }
  }

  /** One new token from Guesty, kept. Only ever called by the one instance that holds the claim. */
  private async ask(conn: Credentials, kept: Access | null, refused: string | undefined): Promise<Access> {
    const { shelf, now } = this.deps;
    if (refused !== undefined) {
      // A token Guesty refuses although it is minutes old will not be cured by another one. Counted per client id:
      // its connections share the token, and the one forced renewal in ten minutes.
      const last = Math.max(kept?.at ?? 0, this.cache.get(conn.name)?.at ?? 0);
      if (last && now() - last < MIN_FORCED_REFRESH_MS) throw new AdapterError("unauthorized", "Guesty refused the saved access; reconnect the Guesty account.");
    }
    // Not for a connection that is gone: it would cost one of the day's five for a call that is refused anyway.
    if (await shelf.removed(conn.id)) throw new Removed();
    let t: { token: string; expiresIn: number };
    try {
      t = await requestToken(this.deps.fetch, this.deps.tokenUrl, conn.clientId, conn.clientSecret);
    } catch (e) {
      if (e instanceof GuestyError) throw new AdapterError("unauthorized", "Guesty refused the saved client id and secret; reconnect the Guesty account.");
      throw e;
    }
    const access = await this.keep(conn.name, { token: t.token, expiresAt: now() + t.expiresIn * 1000, at: now() });
    // Disconnected while Guesty was answering: this call is refused. The token stays where it is kept: it is the
    // client id's, and the other connections made with it go on using it.
    if (await shelf.removed(conn.id).catch(() => false)) throw new Removed();
    return access;
  }
}

export type GuestyDeps = { api: string; fetch: FetchLike };

/** One connection's calls to Guesty. `access` gives the token to call with; given a refused one, another. */
export class GuestyClient {
  private readonly deps: GuestyDeps;
  private readonly access: (refused?: string) => Promise<string>;
  private readonly listingIds: string[];

  constructor(deps: GuestyDeps, access: (refused?: string) => Promise<string>, listingIds: string[]) {
    this.deps = deps;
    this.access = access;
    this.listingIds = listingIds;
  }

  /** One API call. Throws GuestyError for an answer Guesty refused, AdapterError for anything stay/1 can say. */
  async call<T>(method: string, path: string, body?: unknown, write = false): Promise<T> {
    /** The token Guesty refused on the first try. */
    let refused: string | undefined;
    for (;;) {
      let token: string;
      try {
        token = await this.access(refused);
      } catch (e) {
        // No token, so this try sent nothing, and a try before it was refused: Guesty did nothing with the call.
        throw e instanceof AdapterError ? new NotSent(e.code, e.message, e.retryAfter) : e;
      }
      let res: Response;
      try {
        res = await this.deps.fetch(`${this.deps.api}/v1${path}`, {
          method,
          headers: { authorization: `Bearer ${token}`, accept: "application/json", ...(body === undefined ? {} : { "content-type": "application/json" }) },
          body: body === undefined ? undefined : JSON.stringify(body),
          signal: AbortSignal.timeout(write ? WRITE_TIMEOUT_MS : READ_TIMEOUT_MS),
          redirect: "manual",
        });
      } catch {
        throw new AdapterError("upstream_unavailable", "Guesty did not answer in time.");
      }
      if (res.ok) {
        if (res.status === 204) return null as T;
        try {
          return (await res.json()) as T;
        } catch {
          // Guesty took the call and what it said cannot be read: for a write, something may have been made.
          throw new AdapterError("upstream_unavailable", "Guesty's answer could not be read.");
        }
      }
      const errBody = await bodyOf(res);
      if (res.status === 401 && refused === undefined && isTokenError(errBody)) {
        refused = token;
        continue;
      }
      if (res.status === 429) throw new GuestyRateLimited(retryAfterOf(res) ?? 60);
      if (res.status >= 500) throw new AdapterError("upstream_unavailable", `Guesty answered ${res.status}.`, retryAfterOf(res));
      if ((res.status === 401 || res.status === 403) && isTokenError(errBody)) throw new AdapterError("unauthorized", "Guesty refused the saved access; reconnect the Guesty account.");
      throw new GuestyError(res.status, errBody);
    }
  }

  /** Every active listing of the account (or the connection's own list), up to 500. */
  async listings(): Promise<GuestyListing[]> {
    const fields = "_id title nickname accommodates bedrooms bathrooms pictures amenities amenitiesNotIncluded publicDescription timezone defaultCheckInTime defaultCheckOutTime prices terms active isListed";
    const out: GuestyListing[] = [];
    for (let skip = 0; skip < 500; skip += 100) {
      const q = new URLSearchParams({ limit: "100", skip: String(skip), fields });
      if (this.listingIds.length) q.set("ids", this.listingIds.join(",")); // [verify] comma-separated ids
      const page = await this.call<unknown>("GET", `/listings?${q}`);
      const results = Array.isArray(page) ? page : ((page as { results?: GuestyListing[] })?.results ?? []);
      out.push(...(results as GuestyListing[]));
      if (results.length < 100) break;
    }
    return out.filter((l) => l && typeof l._id === "string" && l.active !== false && l.isListed !== false);
  }

  /** Days from `from` to `to` inclusive, with allotment (multi-unit listings). */
  async calendar(listingId: string, from: string, to: string): Promise<GuestyDay[]> {
    const q = new URLSearchParams({ startDate: from, endDate: to, includeAllotment: "true" });
    const raw = await this.call<unknown>("GET", `/availability-pricing/api/calendar/listings/${encodeURIComponent(listingId)}?${q}`);
    // The reference shows one day object; the service answers { data: { days: [...] } }. [verify] Both are read.
    const r = raw as { data?: { days?: GuestyDay[] } | GuestyDay[]; days?: GuestyDay[] };
    if (Array.isArray(raw)) return raw as GuestyDay[];
    if (Array.isArray(r?.data)) return r.data;
    if (Array.isArray(r?.data?.days)) return r.data.days;
    if (Array.isArray(r?.days)) return r.days;
    return [];
  }

  async quote(listingId: string, checkIn: string, checkOut: string, adults: number, children: number): Promise<GuestyQuote> {
    return this.call<GuestyQuote>(
      "POST",
      "/quotes",
      {
        listingId,
        checkInDateLocalized: checkIn,
        checkOutDateLocalized: checkOut,
        source: "BizPlug",
        guestsCount: adults + children,
        numberOfGuests: { numberOfAdults: adults, numberOfChildren: children, numberOfInfants: 0 },
        // Guesty ignores the listing's terms unless told not to (Reservations V3 Booking Flow guide).
        ignoreCalendar: false,
        ignoreTerms: false,
        ignoreBlocks: false,
      },
      true,
    );
  }

  /** A reservation from a quote: "inquiry" (host confirms) or "reserved" for `reservedUntil` hours (a hold). */
  async reserve(args: { quoteId: string; ratePlanId?: string; status: "inquiry" | "reserved"; reservedUntil?: number; guest: { firstName: string; lastName: string; email: string; phones: string[] } }): Promise<{ reservationId: string; confirmationCode?: string; status?: string }> {
    const res = await this.call<{ reservationId?: string; _id?: string; confirmationCode?: string; status?: string }>(
      "POST",
      "/reservations-v3/quote",
      {
        quoteId: args.quoteId,
        ...(args.ratePlanId ? { ratePlanId: args.ratePlanId } : {}),
        status: args.status,
        ...(args.status === "reserved" ? { reservedUntil: args.reservedUntil ?? 0.5 } : {}),
        guest: args.guest,
        ignoreCalendar: false,
        ignoreTerms: false,
        ignoreBlocks: false,
        origin: "BizPlug",
      },
      true,
    );
    const id = res?.reservationId ?? res?._id;
    if (!id) throw new AdapterError("upstream_unavailable", "Guesty created no reservation id.");
    // The booking id BizPlug is given carries this id: it must be short, plain text.
    if (typeof id !== "string" || !RESERVATION_ID.test(id)) throw new AdapterError("upstream_unavailable", "Guesty's reservation id is not in a form this adapter can pass on.");
    return { reservationId: id, confirmationCode: res.confirmationCode, status: res.status };
  }

  async setStatus(reservationId: string, status: "confirmed" | "canceled", extra: Record<string, unknown> = {}) {
    await this.call("PUT", `/reservations-v3/${encodeURIComponent(reservationId)}/status`, { status, ...extra }, true);
  }

  async reservation(reservationId: string): Promise<{ _id?: string; status?: string; confirmationCode?: string } | null> {
    const raw = await this.call<unknown>("GET", `/reservations-v3?reservationIds%5B%5D=${encodeURIComponent(reservationId)}`);
    // [verify] the list's envelope; read the common shapes.
    const r = raw as { reservations?: unknown[]; results?: unknown[]; data?: unknown[] };
    const found = Array.isArray(raw) ? raw : (r?.reservations ?? r?.results ?? r?.data ?? []);
    const list = (Array.isArray(found) ? found : []).filter((x) => x && typeof x === "object") as { _id?: string; reservationId?: string; status?: string; confirmationCode?: string }[];
    // The one with this id. A single item that names no id at all is taken for it; one that names another id never
    // is, so another reservation's status is not read as this one's.
    const one = list.find((x) => (x._id ?? x.reservationId) === reservationId) ?? (list.length === 1 && !(list[0]._id ?? list[0].reservationId) ? list[0] : undefined);
    return one ? { _id: one._id ?? one.reservationId, status: one.status, confirmationCode: one.confirmationCode } : null;
  }

  /** Records BizPlug's checkout payment on the reservation (Guesty did not charge it: a recorded payment). */
  async recordPayment(reservationId: string, amountMajor: number, note: string) {
    await this.call("POST", "/payments/record", { reservationId, amount: amountMajor, paymentMethod: { method: "OTHER" }, note: note.slice(0, 500) }, true);
  }
}

export type GuestyListing = {
  _id: string;
  title?: string;
  nickname?: string;
  accommodates?: number;
  bedrooms?: number;
  bathrooms?: number;
  pictures?: { original?: string; large?: string; regular?: string }[];
  amenities?: string[];
  amenitiesNotIncluded?: string[];
  publicDescription?: { summary?: string; space?: string; houseRules?: string };
  timezone?: string;
  defaultCheckInTime?: string;
  defaultCheckOutTime?: string;
  prices?: { currency?: string };
  terms?: { minNights?: number; maxNights?: number };
  active?: boolean;
  isListed?: boolean;
};

export type GuestyDay = {
  date: string;
  currency?: string;
  price?: number;
  minNights?: number;
  status?: string;
  allotment?: number;
  cta?: boolean;
  ctd?: boolean;
};

export type GuestyMoney = {
  currency?: string;
  invoiceItems?: { normalType?: string; type?: string; title?: string; amount?: number; currency?: string }[];
  nightlyRateInvoiceItems?: { normalType?: string; nightsBreakdown?: { date?: string; basePrice?: number }[] }[];
  subTotalPrice?: number;
  totalTaxes?: number;
};

export type GuestyQuote = {
  _id: string;
  expiresAt?: string;
  rates?: {
    ratePlans?: {
      days?: { date?: string; price?: number; currency?: string }[];
      notApplicable?: Record<string, boolean> | null;
      ratePlan?: { _id?: string; name?: string; cancellationPolicy?: string };
      money?: { money?: GuestyMoney } & GuestyMoney;
    }[];
  };
};
