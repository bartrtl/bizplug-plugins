/**
 * Hospitable Public API v2 client (https://developer.hospitable.com/docs/public-api-docs), one per connection.
 *
 * Access is a Bearer token: a host's Personal Access Token, or a vendor's OAuth access token. An OAuth access token
 * lives 12 hours; it is renewed with the refresh token 5 minutes before it expires. Hospitable gives a new refresh
 * token on every renewal, so the pair is the one thing about a connection that has to be remembered (app.ts keeps it
 * sealed in the store). One caller renews at a time: one in this process, and one among the instances that share the
 * store; the others use what it saves. Hospitable says a replaced refresh token may still work for up to 60 minutes,
 * so the one before is kept and tried once when the current one is refused ("keep the previous refresh token as a
 * fallback", Authentication). A 401 on an API call renews the access once, and never more than once in 10 minutes,
 * so an account that keeps refusing cannot loop.
 */
import { AdapterError, type FetchLike } from "../../kit/src/index.ts";
import type { OAuthClient } from "./config.ts";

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
/** A claim to renew ends by itself after this long: two token requests and the write fit in it. */
const RENEW_CLAIM_MS = 15_000;
/** A call waits this long for another instance's renewal, looking this often, before it answers 503. */
const RENEW_WAIT_MS = 5_000;
const RENEW_POLL_MS = 250;
const PAGE = 100;
const MAX_PAGES = 10;
const RECONNECT = "Hospitable refused the saved access; connect the Hospitable account again.";

const pause = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));
/** The store has nothing for the connection: it was disconnected on another instance, or the store lost it. */
const forgotten = () => new AdapterError("unauthorized", "Hospitable's access for this connection is no longer kept; connect the Hospitable account again.");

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
export async function requestTokens(fetchImpl: FetchLike, oauth: OAuthClient | null, grant: { code: string } | { refreshToken: string }): Promise<OAuthTokens> {
  if (!oauth) throw new AdapterError("upstream_unavailable", "This adapter has no Hospitable vendor credentials.");
  let res: Response;
  try {
    res = await fetchImpl(oauth.tokenUrl, {
      method: "POST",
      headers: { "content-type": "application/json", accept: "application/json" },
      body: JSON.stringify({
        client_id: oauth.clientId,
        client_secret: oauth.clientSecret,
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

/** An OAuth connection's tokens as they are kept: the pair, and the refresh token before it as the fallback. */
export type SavedTokens = { access: string; accessExpiresAt: number; refresh: string; previousRefresh?: string; lastForcedRefreshAt?: number };

export const savedTokens = (t: OAuthTokens, now: number, previousRefresh?: string): SavedTokens => ({
  access: t.access,
  accessExpiresAt: now + t.expiresIn * 1000,
  refresh: t.refresh,
  ...(previousRefresh ? { previousRefresh } : {}),
});

/** Where the tokens are kept, and who may renew them (app.ts: sealed in the store, one entry per connection). */
export type TokenShelf = {
  read(connectionId: string): Promise<SavedTokens | null>;
  write(connectionId: string, tokens: SavedTokens): Promise<void>;
  forget(connectionId: string): Promise<void>;
  /** True once the business has disconnected, on any instance: from then on nothing is kept for the connection. */
  ended(connectionId: string): Promise<boolean>;
  /** True for one caller at a time, on any instance that shares the store: the one that renews. Ends by itself after `ms`. */
  claim(connectionId: string, ms: number): Promise<boolean>;
  release(connectionId: string): Promise<void>;
};

/** What every client of one adapter shares. */
export type HospitableDeps = {
  /** Hospitable's Public API, with its version. */
  api: string;
  fetch: FetchLike;
  now: () => number;
  /** The vendor's OAuth client, when this adapter has one. Without it, kept tokens are used but cannot be renewed. */
  oauth: OAuthClient | null;
  tokens: TokenShelf;
  /** The renewals under way in this process, by connection id. */
  renewing: Map<string, Promise<SavedTokens>>;
  /** How a renewal waits for another instance's. Left out: a timer. */
  sleep?: (ms: number) => Promise<void>;
};

/** What a client calls with: a token as given, which cannot be renewed here, or the tokens kept for an OAuth connection. */
export type Access = { token: string } | { connectionId: string };

export class HospitableClient {
  private readonly deps: HospitableDeps;
  private readonly access: Access;
  /** The connection's tokens as this client last read or renewed them: one look at the store per request. */
  private saved: Promise<SavedTokens | null> | null = null;

  constructor(deps: HospitableDeps, access: Access) {
    this.deps = deps;
    this.access = access;
  }

  /** A token to call with. `force` asks for a new one after Hospitable refused the current one. */
  async token(force = false): Promise<string> {
    const a = this.access;
    if ("token" in a) {
      // A Personal Access Token cannot be renewed: a refused one is the end of the connection.
      if (force) throw new AdapterError("unauthorized", RECONNECT);
      return a.token;
    }
    const { deps } = this;
    const id = a.connectionId;
    const saved = await (this.saved ??= deps.tokens.read(id));
    if (!saved) throw forgotten();
    if (!force && saved.accessExpiresAt - REFRESH_EARLY_MS > deps.now()) return saved.access;
    if (force && saved.lastForcedRefreshAt && deps.now() - saved.lastForcedRefreshAt < MIN_FORCED_REFRESH_MS) throw new AdapterError("unauthorized", RECONNECT);
    // One renewal per connection in this process, however many calls wait for it.
    let running = deps.renewing.get(id);
    if (!running) {
      running = this.renew(id, force, saved.access).finally(() => deps.renewing.delete(id));
      deps.renewing.set(id, running);
    }
    const next = await running;
    this.saved = Promise.resolve(next);
    return next.access;
  }

  /**
   * Usable tokens for the connection: renewed here, or by whoever was renewing them. Among the instances that share
   * the store one renews at a time, so a refresh token is not spent twice.
   */
  private async renew(id: string, force: boolean, had: string): Promise<SavedTokens> {
    const { deps } = this;
    const usable = (t: SavedTokens) => t.accessExpiresAt - REFRESH_EARLY_MS > deps.now() && (!force || t.access !== had);
    for (let waited = 0; ; waited += RENEW_POLL_MS) {
      if (await deps.tokens.claim(id, RENEW_CLAIM_MS)) {
        try {
          // Another instance may have renewed it meanwhile.
          const fresh = await deps.tokens.read(id);
          if (!fresh) throw forgotten();
          return usable(fresh) ? fresh : await this.exchange(id, fresh, force);
        } finally {
          await deps.tokens.release(id).catch(() => undefined);
        }
      }
      // Another instance is renewing: wait for what it saves.
      if (waited >= RENEW_WAIT_MS) throw new AdapterError("upstream_unavailable", "Hospitable's access for this connection is being renewed; try again shortly.", 5);
      await (deps.sleep ?? pause)(RENEW_POLL_MS);
      const theirs = await deps.tokens.read(id);
      if (!theirs) throw forgotten();
      if (usable(theirs)) return theirs;
    }
  }

  /** A new pair from Hospitable for the refresh token, or for the one before it, saved before it is used. */
  private async exchange(id: string, fresh: SavedTokens, force: boolean): Promise<SavedTokens> {
    const { deps } = this;
    let tokens: OAuthTokens | null = null;
    let used = "";
    for (const refresh of [fresh.refresh, ...(fresh.previousRefresh ? [fresh.previousRefresh] : [])]) {
      try {
        tokens = await requestTokens(deps.fetch, deps.oauth, { refreshToken: refresh });
        used = refresh;
        break;
      } catch (e) {
        if (!(e instanceof HospitableError)) throw e;
      }
    }
    if (!tokens) {
      // Another instance may have renewed with the same refresh token a moment ago and be about to save the new
      // pair (its claim ran out before it was done): look for it for a second before giving the connection up.
      for (let i = 0; i < 4; i++) {
        const now = await deps.tokens.read(id);
        if (now && now.refresh !== fresh.refresh && now.accessExpiresAt - REFRESH_EARLY_MS > deps.now()) return now;
        if (i < 3) await (deps.sleep ?? pause)(RENEW_POLL_MS);
      }
      throw new AdapterError("unauthorized", RECONNECT);
    }
    const forcedAt = force ? deps.now() : fresh.lastForcedRefreshAt;
    const next: SavedTokens = { ...savedTokens(tokens, deps.now(), used), ...(forcedAt ? { lastForcedRefreshAt: forcedAt } : {}) };
    // The new refresh token replaces the one just used: losing it would end the connection, so the write is tried twice.
    try {
      await deps.tokens.write(id, next);
    } catch {
      await deps.tokens.write(id, next);
    }
    // A business that disconnected while Hospitable answered stays forgotten. A disconnection is noted before its
    // tokens are removed, and looked for here after the write: whichever came last, nothing is left.
    if (await deps.tokens.ended(id)) {
      await deps.tokens.forget(id);
      throw forgotten();
    }
    return next;
  }

  /** One API call. Throws HospitableError for an answer Hospitable refused, AdapterError for anything stay/1 can say. */
  async call<T>(method: "GET" | "POST", path: string, body?: unknown): Promise<T> {
    let retried = false;
    for (;;) {
      const token = await this.token(retried);
      let res: Response;
      try {
        res = await this.deps.fetch(`${this.deps.api}${path}`, {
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
