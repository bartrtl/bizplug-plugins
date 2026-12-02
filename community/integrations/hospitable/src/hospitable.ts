/**
 * Hospitable Public API v2 client (https://developer.hospitable.com/docs/public-api-docs), one per connection.
 *
 * Access is a Bearer token: a host's Personal Access Token, or a vendor's OAuth access token. An OAuth access token
 * lives 12 hours; it is renewed with the refresh token 5 minutes before it expires, and concurrent renewals in one
 * process share one request. Hospitable gives a new refresh token on every renewal and says a replaced one may still
 * work for up to 60 minutes, so the one before is kept and tried once when the current one is refused ("keep the
 * previous refresh token as a fallback", Authentication). A 401 on an API call renews the access once, and never more
 * than once in 10 minutes, so an account that keeps refusing cannot loop.
 */
import { AdapterError } from "./errors.ts";
import { open, seal } from "./seal.ts";
import type { Config } from "./config.ts";
import type { Connection, HospitableAuth, Store } from "./store.ts";

export type FetchLike = (url: string, init: { method: string; headers: Record<string, string>; body?: string; signal?: AbortSignal; redirect?: "manual" }) => Promise<Response>;

/** An answer Hospitable refused (4xx) that stay/1 has no word for; the caller decides what it means. */
export class HospitableError extends Error {
  readonly status: number;
  readonly body: unknown;
  constructor(status: number, body: unknown) {
    super(`Hospitable answered ${status}`);
    this.status = status;
    this.body = body;
  }
}

const REFRESH_EARLY_MS = 5 * 60_000;
const MIN_FORCED_REFRESH_MS = 10 * 60_000;
/** BizPlug waits 8 seconds for a read call, and a quote is a calendar and then a quote: each gets under half. */
const READ_TIMEOUT_MS = 3_500;
/** Hospitable documents 43200 seconds; used only when a token answer leaves `expires_in` out. */
const ACCESS_SECONDS = 43_200;
const PAGE = 100;
const MAX_PAGES = 10;
const RECONNECT = "Hospitable refused the saved access; connect the Hospitable account again.";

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

export type OAuthTokens = { access: string; refresh: string; expiresIn: number };

/** Hospitable's OAuth token endpoint: an authorization code, or a refresh token, for a new pair of tokens. */
export async function requestTokens(fetchImpl: FetchLike, cfg: Config, grant: { code: string } | { refreshToken: string }): Promise<OAuthTokens> {
  if (!cfg.oauth) throw new AdapterError("upstream_unavailable", "This adapter has no Hospitable vendor credentials.");
  let res: Response;
  try {
    res = await fetchImpl(cfg.oauth.tokenUrl, {
      method: "POST",
      headers: { "content-type": "application/json", accept: "application/json" },
      body: JSON.stringify({
        client_id: cfg.oauth.clientId,
        client_secret: cfg.oauth.clientSecret,
        ...("code" in grant ? { grant_type: "authorization_code", code: grant.code } : { grant_type: "refresh_token", refresh_token: grant.refreshToken }),
      }),
      signal: AbortSignal.timeout(READ_TIMEOUT_MS),
      redirect: "manual",
    });
  } catch {
    throw new AdapterError("upstream_unavailable", "Hospitable's sign-in service did not answer.");
  }
  if (res.status === 400 || res.status === 401 || res.status === 403) {
    const refused = await bodyOf(res);
    // The vendor's own credentials refused (OAuth's `invalid_client`) is this adapter's fault, not the business's.
    if ((refused as { error?: unknown } | null)?.error === "invalid_client") throw new AdapterError("upstream_unavailable", "Hospitable refused this adapter's vendor credentials.");
    throw new HospitableError(res.status, refused);
  }
  if (!res.ok) throw new AdapterError("upstream_unavailable", `Hospitable's sign-in service answered ${res.status}.`, retryAfterOf(res));
  const json = (await bodyOf(res)) as { access_token?: unknown; refresh_token?: unknown; expires_in?: unknown } | null;
  if (typeof json?.access_token !== "string" || !json.access_token || typeof json.refresh_token !== "string" || !json.refresh_token)
    throw new AdapterError("upstream_unavailable", "Hospitable's token answer had no access and refresh token.");
  const expiresIn = typeof json.expires_in === "number" && json.expires_in > 0 ? json.expires_in : ACCESS_SECONDS;
  return { access: json.access_token, refresh: json.refresh_token, expiresIn };
}

/** A new pair of tokens as a connection keeps them: sealed, with the refresh token before kept as the fallback. */
export function oauthAuth(t: OAuthTokens, sealKey: Buffer, now: number, previousRefresh?: string): HospitableAuth {
  return { kind: "oauth", access: seal(t.access, sealKey), accessExpiresAt: now + t.expiresIn * 1000, refresh: seal(t.refresh, sealKey), ...(previousRefresh ? { previousRefresh } : {}) };
}

const inflight = new Map<string, Promise<string>>();

export type HospitableDeps = { cfg: Config; store: Store; fetch: FetchLike; now?: () => number };

export class HospitableClient {
  private readonly deps: HospitableDeps;
  private conn: Connection;
  constructor(deps: HospitableDeps, conn: Connection) {
    this.deps = deps;
    this.conn = conn;
  }

  private now() {
    return (this.deps.now ?? Date.now)();
  }

  /** A token to call with. `force` asks for a new one after Hospitable refused the current one. */
  async token(force = false): Promise<string> {
    const { sealKey } = this.deps.cfg;
    const auth = this.conn.auth;
    if (auth.kind === "pat") {
      // A Personal Access Token cannot be renewed: a refused one is the end of the connection.
      if (force) throw new AdapterError("unauthorized", RECONNECT);
      return open(auth.token, sealKey);
    }
    if (!force && auth.accessExpiresAt - REFRESH_EARLY_MS > this.now()) return open(auth.access, sealKey);
    if (force && this.conn.lastForcedRefreshAt && this.now() - this.conn.lastForcedRefreshAt < MIN_FORCED_REFRESH_MS) throw new AdapterError("unauthorized", RECONNECT);
    const running = inflight.get(this.conn.id);
    if (running) return running;
    const p = this.refresh(force);
    inflight.set(this.conn.id, p);
    try {
      return await p;
    } finally {
      inflight.delete(this.conn.id);
    }
  }

  private async refresh(force: boolean): Promise<string> {
    const { sealKey } = this.deps.cfg;
    // Another instance may have renewed it meanwhile.
    const fresh = await this.deps.store.connection(this.conn.id);
    if (!fresh || fresh.auth.kind !== "oauth") throw new AdapterError("unauthorized", "This connection was removed.");
    const had = this.conn.auth.kind === "oauth" ? this.conn.auth.access : "";
    if (fresh.auth.accessExpiresAt - REFRESH_EARLY_MS > this.now() && (!force || fresh.auth.access !== had)) {
      this.conn = fresh;
      return open(fresh.auth.access, sealKey);
    }
    const candidates = [fresh.auth.refresh, ...(fresh.auth.previousRefresh ? [fresh.auth.previousRefresh] : [])];
    let tokens: OAuthTokens | null = null;
    let used = "";
    for (const sealed of candidates) {
      try {
        tokens = await requestTokens(this.deps.fetch, this.deps.cfg, { refreshToken: open(sealed, sealKey) });
        used = sealed;
        break;
      } catch (e) {
        if (!(e instanceof HospitableError)) throw e;
      }
    }
    if (!tokens) {
      // Another instance of the adapter may have renewed with the same refresh token a moment ago and be about to
      // save the new pair: look for it for a second before giving the connection up.
      for (let i = 0; i < 4; i++) {
        const now = await this.deps.store.connection(this.conn.id);
        if (now?.auth.kind === "oauth" && now.auth.refresh !== fresh.auth.refresh && now.auth.accessExpiresAt - REFRESH_EARLY_MS > this.now()) {
          this.conn = now;
          return open(now.auth.access, sealKey);
        }
        if (i < 3) await new Promise((r) => setTimeout(r, 250));
      }
      throw new AdapterError("unauthorized", RECONNECT);
    }
    const patch = { auth: oauthAuth(tokens, sealKey, this.now(), used), ...(force ? { lastForcedRefreshAt: this.now() } : {}) };
    // The new refresh token replaces the one just used: losing it would end the connection, so the write is tried twice.
    try {
      await this.deps.store.updateConnection(this.conn.id, patch);
    } catch {
      await this.deps.store.updateConnection(this.conn.id, patch);
    }
    this.conn = { ...fresh, ...patch };
    return tokens.access;
  }

  /** One API call. Throws HospitableError for an answer Hospitable refused, AdapterError for anything stay/1 can say. */
  async call<T>(method: "GET" | "POST", path: string, body?: unknown): Promise<T> {
    let retried = false;
    for (;;) {
      const token = await this.token(retried);
      let res: Response;
      try {
        res = await this.deps.fetch(`${this.deps.cfg.hospitableApi}${path}`, {
          method,
          headers: { authorization: `Bearer ${token}`, accept: "application/json", ...(body === undefined ? {} : { "content-type": "application/json" }) },
          body: body === undefined ? undefined : JSON.stringify(body),
          signal: AbortSignal.timeout(READ_TIMEOUT_MS),
          redirect: "manual",
        });
      } catch {
        throw new AdapterError("upstream_unavailable", "Hospitable did not answer in time.");
      }
      if (res.ok) {
        const json = await bodyOf(res);
        if (!json || typeof json !== "object") throw new AdapterError("upstream_unavailable", "Hospitable's answer was not JSON.");
        return json as T;
      }
      const errBody = await bodyOf(res);
      if (res.status === 401) {
        if (!retried) {
          retried = true;
          continue;
        }
        throw new AdapterError("unauthorized", RECONNECT);
      }
      if (res.status === 429) throw new AdapterError("upstream_unavailable", "Hospitable's rate limit was reached; try again shortly.", retryAfterOf(res) ?? 60);
      if (res.status >= 500) throw new AdapterError("upstream_unavailable", `Hospitable answered ${res.status}.`, retryAfterOf(res));
      throw new HospitableError(res.status, errBody);
    }
  }

  /** Every property of the account, up to 1,000 (Get Properties, 100 a page). */
  async properties(): Promise<HospitableProperty[]> {
    const out: HospitableProperty[] = [];
    for (let page = 1; page <= MAX_PAGES; page++) {
      const r = await this.call<{ data?: unknown; meta?: { last_page?: unknown } }>("GET", `/properties?per_page=${PAGE}&page=${page}`);
      if (!Array.isArray(r.data)) throw new AdapterError("upstream_unavailable", "Hospitable's list of properties was not in the documented form.");
      out.push(...(r.data as HospitableProperty[]));
      const last = r.meta?.last_page;
      if (r.data.length < PAGE || (typeof last === "number" && page >= last)) break;
    }
    return out.filter((p) => p && typeof p === "object" && typeof p.id === "string");
  }

  /** The days from `from` to `to` inclusive (Get Property Calendar). */
  async calendar(propertyId: string, from: string, to: string): Promise<HospitableDay[]> {
    const q = new URLSearchParams({ start_date: from, end_date: to });
    const r = await this.call<{ data?: { days?: unknown } }>("GET", `/properties/${encodeURIComponent(propertyId)}/calendar?${q}`);
    if (!Array.isArray(r.data?.days)) throw new AdapterError("upstream_unavailable", "Hospitable's calendar was not in the documented form.");
    return (r.data.days as HospitableDay[]).filter((d) => d && typeof d === "object" && typeof d.date === "string");
  }

  /**
   * A quote for one stay (Generate a quote; scope `quote:write`, an active Direct plan). No guest details are sent:
   * stay/1 gives none on a quote. Hospitable counts `children` as under 11 and has `infants` and `pets` of its own;
   * stay/1 has only adults and children, so infants and pets are left out.
   */
  async quote(propertyId: string, checkIn: string, checkOut: string, adults: number, children: number): Promise<unknown> {
    const r = await this.call<{ data?: unknown }>("POST", `/properties/${encodeURIComponent(propertyId)}/quote`, { checkin_date: checkIn, checkout_date: checkOut, guests: { adults, children } });
    return r.data;
  }
}

/** The fields of a property this adapter reads (Property, as documented). */
export type HospitableProperty = {
  id: string;
  name?: unknown;
  public_name?: unknown;
  picture?: unknown;
  listed?: unknown;
  amenities?: unknown;
  description?: unknown;
  summary?: unknown;
  "check-in"?: unknown;
  "check-out"?: unknown;
  currency?: unknown;
  capacity?: { max?: unknown; bedrooms?: unknown; bathrooms?: unknown } | null;
  house_rules?: { pets_allowed?: unknown } | null;
};

/** One day of a property's calendar, as documented. */
export type HospitableDay = {
  date: string;
  min_stay?: unknown;
  status?: { reason?: unknown; available?: unknown } | null;
  price?: { amount?: unknown; currency?: unknown } | null;
  closed_for_checkin?: unknown;
  closed_for_checkout?: unknown;
};
