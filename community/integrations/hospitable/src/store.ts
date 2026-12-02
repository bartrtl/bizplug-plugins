/**
 * What the adapter keeps. Never a guest's details (it is sent none), never a secret in the clear: the connection
 * token only as its SHA-256, Hospitable's tokens sealed (seal.ts).
 */
export type HospitableAuth =
  /** A Personal Access Token the host made in Hospitable. Sealed. */
  | { kind: "pat"; token: string }
  /**
   * OAuth for vendors: an access token (12 hours) and a refresh token (90 days), both sealed. Hospitable gives a new
   * refresh token on every refresh and asks integrations to keep the one before as a fallback.
   */
  | { kind: "oauth"; access: string; accessExpiresAt: number; refresh: string; previousRefresh?: string };

export type Connection = {
  id: string;
  /** SHA-256 of the connection token; `pending-<id>` until the connection is checked and handed to BizPlug. */
  tokenHash: string;
  auth: HospitableAuth;
  /** The properties this connection offers; empty is every listed property of the account. */
  propertyIds: string[];
  label: string;
  createdAt: string;
  /** When Hospitable's access was last renewed after a refused call (ms), so a broken account cannot loop. */
  lastForcedRefreshAt?: number;
  /** A connection never handed to BizPlug is removed after this time (ms). Unset once it is connected. */
  pendingUntil?: number;
};

export type OfferRecord = {
  id: string;
  connectionId: string;
  unit: string;
  checkIn: string;
  checkOut: string;
  adults: number;
  children: number;
  /** Hospitable's quote id. */
  quoteId: string;
  /** Minor units, as stay/1 counts them. */
  total: number;
  currency: string;
  validUntil: number;
  checkout: string[];
  /** Hospitable's own booking flow for this quote: where /go/<id> sends the guest. */
  bookingUrl?: string;
  /** Kept a day, so /go/<id> still answers after the 10-minute offer. */
  expiresAt: number;
};

/** One business connecting with Hospitable's sign-in (stay/1 §10, redirect). */
export type ConnectAttempt = {
  /** Random; the `state` this adapter gives Hospitable. */
  id: string;
  /** SHA-256 of the cookie set in the browser that started it. */
  browserHash: string;
  /** BizPlug's signed state, kept to send back and to compare at /v1/connect/token. */
  bizplugState: string;
  returnUrl: string;
  expiresAt: number;
  /** Set when Hospitable sent the browser back: SHA-256 of the one-time code given to BizPlug, and when. */
  codeHash?: string;
  codeIssuedAt?: number;
  connectionId?: string;
};

export interface Store {
  connectionByTokenHash(hash: string): Promise<Connection | null>;
  connection(id: string): Promise<Connection | null>;
  putConnection(c: Connection): Promise<void>;
  /** A key set to `undefined` in `patch` is removed. */
  updateConnection(id: string, patch: Partial<Connection>): Promise<void>;
  deleteConnection(id: string): Promise<void>;
  /** False when the jti was already seen and has not expired. */
  rememberJti(jti: string, expiresAt: number): Promise<boolean>;
  putOffer(o: OfferRecord): Promise<void>;
  offer(id: string): Promise<OfferRecord | null>;
  putAttempt(a: ConnectAttempt): Promise<void>;
  /**
   * The attempt `id` that has no code yet, with `patch` applied: atomic, so Hospitable's answer is used once. Null
   * when there is none, it has expired or it was used.
   */
  claimAttempt(id: string, patch: Pick<ConnectAttempt, "codeHash" | "codeIssuedAt" | "connectionId">): Promise<ConnectAttempt | null>;
  /** The attempt a one-time code belongs to, removed in the same step: a code works once. */
  takeAttemptByCode(codeHash: string): Promise<ConnectAttempt | null>;
}

/** For tests and local development: everything is lost on restart. */
export class MemoryStore implements Store {
  private connections = new Map<string, Connection>();
  private jtis = new Map<string, number>();
  private offers = new Map<string, OfferRecord>();
  private attempts = new Map<string, ConnectAttempt>();
  private readonly now: () => number;
  constructor(now: () => number = Date.now) {
    this.now = now;
  }
  private live(c: Connection | undefined) {
    if (c?.pendingUntil !== undefined && c.pendingUntil <= this.now()) {
      this.connections.delete(c.id);
      return null;
    }
    return c ? structuredClone(c) : null;
  }
  async connectionByTokenHash(hash: string) {
    for (const c of this.connections.values()) if (c.tokenHash === hash) return this.live(c);
    return null;
  }
  async connection(id: string) {
    return this.live(this.connections.get(id));
  }
  async putConnection(c: Connection) {
    this.connections.set(c.id, structuredClone(c));
  }
  async updateConnection(id: string, patch: Partial<Connection>) {
    const c = this.connections.get(id);
    if (!c) return;
    const next = { ...c, ...structuredClone(patch) } as Record<string, unknown>;
    for (const [k, v] of Object.entries(patch)) if (v === undefined) delete next[k];
    this.connections.set(id, next as Connection);
  }
  async deleteConnection(id: string) {
    this.connections.delete(id);
  }
  async rememberJti(jti: string, expiresAt: number) {
    const now = this.now();
    for (const [k, v] of this.jtis) if (v <= now) this.jtis.delete(k);
    if (this.jtis.has(jti)) return false;
    this.jtis.set(jti, expiresAt);
    return true;
  }
  async putOffer(o: OfferRecord) {
    this.offers.set(o.id, structuredClone(o));
  }
  async offer(id: string) {
    const o = this.offers.get(id);
    return o && o.expiresAt > this.now() ? structuredClone(o) : null;
  }
  async putAttempt(a: ConnectAttempt) {
    for (const [k, v] of this.attempts) if (v.expiresAt <= this.now()) this.attempts.delete(k);
    this.attempts.set(a.id, structuredClone(a));
  }
  async claimAttempt(id: string, patch: Pick<ConnectAttempt, "codeHash" | "codeIssuedAt" | "connectionId">) {
    const a = this.attempts.get(id);
    if (!a || a.expiresAt <= this.now() || a.codeHash) return null;
    const next = { ...a, ...patch };
    this.attempts.set(id, next);
    return structuredClone(next);
  }
  async takeAttemptByCode(codeHash: string) {
    for (const [k, a] of this.attempts)
      if (a.codeHash === codeHash) {
        this.attempts.delete(k);
        return a.expiresAt > this.now() ? structuredClone(a) : null;
      }
    return null;
  }
}
