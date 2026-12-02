/**
 * What the adapter keeps. Never a guest's details (they pass through to Lodgify and are not stored), never a secret
 * in the clear: the connection token only as its SHA-256, the Lodgify API key sealed (seal.ts).
 */
export type Connection = {
  id: string;
  /** SHA-256 of the connection token; `pending-<id>` until the connection is checked and handed to BizPlug. */
  tokenHash: string;
  /** The business's Lodgify API key. Sealed. */
  apiKey: string;
  /** The Lodgify properties this connection offers; empty is every active property of the account. */
  propertyIds: number[];
  /** The business's own booking page, with placeholders (README: Connect a business). Unset: no booking link. */
  bookingUrl?: string;
  /** The one currency this connection's rentals are in (BizPlug takes one currency per inventory). */
  currency: string;
  label: string;
  createdAt: string;
  /**
   * A connection BizPlug never used is removed after this time (ms): one still being checked, or one whose token was
   * handed out in an answer that may never have arrived. Unset at the first call made with its token.
   */
  pendingUntil?: number;
};

export type OfferRecord = {
  id: string;
  connectionId: string;
  unit: string;
  propertyId: number;
  roomTypeId: number;
  checkIn: string;
  checkOut: string;
  adults: number;
  children: number;
  /** Minor units, as stay/1 counts them. */
  total: number;
  currency: string;
  validUntil: number;
  checkout: string[];
  /** The business's booking page for this stay: where /go/<id> sends the guest. */
  bookingUrl?: string;
  /** When a booking request for this offer was started (ms), so one offer makes one request. */
  bookClaimedAt?: number;
  /** Lodgify's id of the enquiry made for this offer, written as soon as Lodgify answers it. */
  enquiryId?: number;
  /** Kept a day, so /go/<id> still answers after the 10-minute offer. */
  expiresAt: number;
};

export type BookingState = "requested" | "declined" | "confirmed";

/** A request sent to the host's Lodgify inbox for a quote (stay/1 `host_confirms`). No guest details. */
export type Booking = {
  /** The id BizPlug is given: the id of the offer it was made for (the adapter's own, so no two connections share one). */
  id: string;
  connectionId: string;
  enquiryId: number;
  total: number;
  currency: string;
  createdAt: string;
  /** Removed some time after the stay ends. */
  expiresAt: number;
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
  /**
   * Marks an offer as being booked, atomically: true for the one caller that may send the request to Lodgify. False
   * when another call claimed it at or after `staleBefore` (a claim older than that was left by a call that died).
   */
  claimOffer(id: string, at: number, staleBefore: number): Promise<boolean>;
  /** Gives a claim back after Lodgify refused, so the request can be tried again. */
  releaseOffer(id: string): Promise<void>;
  /** Writes the enquiry Lodgify made for an offer onto the offer, so a later call finds it whatever else failed. */
  setOfferEnquiry(id: string, enquiryId: number): Promise<void>;
  putBooking(b: Booking): Promise<void>;
  booking(id: string): Promise<Booking | null>;
}

/** For tests and local development: everything is lost on restart. */
export class MemoryStore implements Store {
  private connections = new Map<string, Connection>();
  private jtis = new Map<string, number>();
  private offers = new Map<string, OfferRecord>();
  private bookings = new Map<string, Booking>();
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
    for (const [k, v] of this.offers) if (v.expiresAt <= this.now()) this.offers.delete(k);
    this.offers.set(o.id, structuredClone(o));
  }
  async offer(id: string) {
    const o = this.offers.get(id);
    return o && o.expiresAt > this.now() ? structuredClone(o) : null;
  }
  async claimOffer(id: string, at: number, staleBefore: number) {
    const o = this.offers.get(id);
    if (!o || o.expiresAt <= this.now() || (o.bookClaimedAt !== undefined && o.bookClaimedAt >= staleBefore)) return false;
    o.bookClaimedAt = at;
    return true;
  }
  async releaseOffer(id: string) {
    const o = this.offers.get(id);
    if (o) delete o.bookClaimedAt;
  }
  async setOfferEnquiry(id: string, enquiryId: number) {
    const o = this.offers.get(id);
    if (o) o.enquiryId = enquiryId;
  }
  async putBooking(b: Booking) {
    for (const [k, v] of this.bookings) if (v.expiresAt <= this.now()) this.bookings.delete(k);
    this.bookings.set(b.id, structuredClone(b));
  }
  async booking(id: string) {
    const b = this.bookings.get(id);
    return b && b.expiresAt > this.now() ? structuredClone(b) : null;
  }
}
