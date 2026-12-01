/**
 * Guesty Open API client (https://open-api-docs.guesty.com), one per connection.
 *
 * Tokens: OAuth2 client credentials at /oauth2/token, scope open-api. A token lives 24 hours and Guesty issues at
 * most five per client id per 24 hours, so the token is kept in the store (shared by every instance of the
 * adapter), reused until 5 minutes before it expires, and concurrent refreshes in one process share one request.
 * A 401 that is about the token is retried once with a new token, and never more than once every 10 minutes, so a
 * misbehaving account cannot burn the day's tokens. (msg2ai-server's Guesty sync read a stored token with no expiry
 * check and failed silently once it lapsed: PMS_INTEGRATIONS_SUMMARY.md §7.1. Not repeated here.)
 *
 * Guesty answers 401 for some business refusals too (a quote for dates the calendar does not allow), so a 401 is
 * treated as a token problem only when its body says so (isTokenError).
 */
import { AdapterError } from "./errors.ts";
import { open, seal } from "./seal.ts";
import type { Config } from "./config.ts";
import type { Connection, Store } from "./store.ts";

export type FetchLike = (url: string, init: { method: string; headers: Record<string, string>; body?: string; signal?: AbortSignal; redirect?: "manual" }) => Promise<Response>;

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

const REFRESH_EARLY_MS = 5 * 60_000;
const MIN_FORCED_REFRESH_MS = 10 * 60_000;
const READ_TIMEOUT_MS = 7_000;
const WRITE_TIMEOUT_MS = 15_000;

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
export async function requestToken(fetchImpl: FetchLike, cfg: Config, clientId: string, clientSecret: string): Promise<{ token: string; expiresIn: number }> {
  let res: Response;
  try {
    res = await fetchImpl(cfg.guestyTokenUrl, {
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
  const json = (await res.json()) as { access_token?: string; expires_in?: number };
  if (!json.access_token) throw new AdapterError("upstream_unavailable", "Guesty's token answer had no token.");
  return { token: json.access_token, expiresIn: json.expires_in ?? 86_400 };
}

const inflight = new Map<string, Promise<string>>();

export type GuestyDeps = { cfg: Config; store: Store; fetch: FetchLike; now?: () => number };

export class GuestyClient {
  private readonly deps: GuestyDeps;
  private conn: Connection;
  constructor(deps: GuestyDeps, conn: Connection) {
    this.deps = deps;
    this.conn = conn;
  }

  private now() {
    return (this.deps.now ?? Date.now)();
  }

  /** A valid token: the stored one, else one new one shared by concurrent callers. */
  async token(force = false): Promise<string> {
    const { sealKey } = this.deps.cfg;
    const stored = this.conn.guestyToken;
    if (!force && stored && stored.expiresAt - REFRESH_EARLY_MS > this.now()) return open(stored.sealed, sealKey);
    if (force && this.conn.lastTokenAt && this.now() - this.conn.lastTokenAt < MIN_FORCED_REFRESH_MS)
      throw new AdapterError("unauthorized", "Guesty refused the saved access; reconnect the Guesty account.");
    const running = inflight.get(this.conn.id);
    if (running) return running;
    const p = (async () => {
      // Another instance may have refreshed it meanwhile.
      const fresh = await this.deps.store.connection(this.conn.id);
      if (!fresh) throw new AdapterError("unauthorized", "This connection was removed.");
      if (!force && fresh.guestyToken && fresh.guestyToken.expiresAt - REFRESH_EARLY_MS > this.now()) {
        this.conn = fresh;
        return open(fresh.guestyToken.sealed, sealKey);
      }
      let t: { token: string; expiresIn: number };
      try {
        t = await requestToken(this.deps.fetch, this.deps.cfg, fresh.clientId, open(fresh.clientSecret, sealKey));
      } catch (e) {
        if (e instanceof GuestyError) throw new AdapterError("unauthorized", "Guesty refused the saved client id and secret; reconnect the Guesty account.");
        throw e;
      }
      const patch = { guestyToken: { sealed: seal(t.token, sealKey), expiresAt: this.now() + t.expiresIn * 1000 }, lastTokenAt: this.now() };
      await this.deps.store.updateConnection(this.conn.id, patch);
      this.conn = { ...fresh, ...patch };
      return t.token;
    })();
    inflight.set(this.conn.id, p);
    try {
      return await p;
    } finally {
      inflight.delete(this.conn.id);
    }
  }

  /** One API call. Throws GuestyError for an answer Guesty refused, AdapterError for anything stay/1 can say. */
  async call<T>(method: string, path: string, body?: unknown, write = false): Promise<T> {
    let retried = false;
    for (;;) {
      const token = await this.token(retried);
      let res: Response;
      try {
        res = await this.deps.fetch(`${this.deps.cfg.guestyApi}/v1${path}`, {
          method,
          headers: { authorization: `Bearer ${token}`, accept: "application/json", ...(body === undefined ? {} : { "content-type": "application/json" }) },
          body: body === undefined ? undefined : JSON.stringify(body),
          signal: AbortSignal.timeout(write ? WRITE_TIMEOUT_MS : READ_TIMEOUT_MS),
          redirect: "manual",
        });
      } catch {
        throw new AdapterError("upstream_unavailable", "Guesty did not answer in time.");
      }
      if (res.ok) return (res.status === 204 ? null : await res.json()) as T;
      const errBody = await bodyOf(res);
      if (res.status === 401 && !retried && isTokenError(errBody)) {
        retried = true;
        continue;
      }
      if (res.status === 429) throw new AdapterError("upstream_unavailable", "Guesty's rate limit was reached; try again shortly.", retryAfterOf(res) ?? 60);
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
      if (this.conn.listingIds.length) q.set("ids", this.conn.listingIds.join(",")); // [verify] comma-separated ids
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
    const id = res.reservationId ?? res._id;
    if (!id) throw new AdapterError("upstream_unavailable", "Guesty created no reservation id.");
    return { reservationId: id, confirmationCode: res.confirmationCode, status: res.status };
  }

  async setStatus(reservationId: string, status: "confirmed" | "canceled", extra: Record<string, unknown> = {}) {
    await this.call("PUT", `/reservations-v3/${encodeURIComponent(reservationId)}/status`, { status, ...extra }, true);
  }

  async reservation(reservationId: string): Promise<{ _id?: string; status?: string; confirmationCode?: string } | null> {
    const raw = await this.call<unknown>("GET", `/reservations-v3?reservationIds%5B%5D=${encodeURIComponent(reservationId)}`);
    // [verify] the list's envelope; read the common shapes.
    const r = raw as { reservations?: unknown[]; results?: unknown[]; data?: unknown[] };
    const list = (Array.isArray(raw) ? raw : (r?.reservations ?? r?.results ?? r?.data ?? [])) as { _id?: string; reservationId?: string; status?: string; confirmationCode?: string }[];
    const one = list.find((x) => (x._id ?? x.reservationId) === reservationId) ?? (list.length === 1 ? list[0] : undefined);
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
