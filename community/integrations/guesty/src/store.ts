/**
 * What the adapter keeps. Never a guest's details beyond a booking's id and state, never a secret in the clear: the
 * connection token only as its SHA-256, the Guesty client secret and access token sealed (seal.ts).
 */
export type Connection = {
  id: string;
  tokenHash: string;
  clientId: string;
  /** Sealed. */
  clientSecret: string;
  /** The business's own booking page, for partner_link; may hold {check_in} {check_out} {adults} {children} {guests} {unit}. */
  bookingUrl?: string;
  /** The listings this connection offers; empty is every active listing of the account. */
  listingIds: string[];
  label: string;
  createdAt: string;
  /** Guesty's access token, sealed, and when it expires (ms). Shared by every instance of the adapter. */
  guestyToken?: { sealed: string; expiresAt: number };
  /** When a token was last requested from Guesty (ms): Guesty allows five a day per client id. */
  lastTokenAt?: number;
};

export type OfferRecord = {
  id: string;
  connectionId: string;
  unit: string;
  checkIn: string;
  checkOut: string;
  adults: number;
  children: number;
  quoteId: string;
  ratePlanId?: string;
  /** Minor units. */
  total: number;
  currency: string;
  validUntil: number;
  checkout: string[];
  bookingUrl?: string;
  /** Kept a day, so /go/<id> still answers after the 10-minute offer. */
  expiresAt: number;
};

export type BookingState = "held" | "confirmed" | "released" | "requested" | "declined";
/** `confirming`: one instance claimed the hold to confirm it and record the payment (Booking.claimedAt). */
export type StoredBookingState = BookingState | "confirming";

export type Booking = {
  /** Guesty's reservation id. */
  id: string;
  connectionId: string;
  method: "bizplug_checkout" | "host_confirms";
  offerId: string;
  total: number;
  currency: string;
  state: StoredBookingState;
  holdUntil?: number;
  /** When an instance claimed it for confirming (ms); a claim older than 2 minutes may be taken over. */
  claimedAt?: number;
  reservationId?: string;
  /** The payment BizPlug confirmed, and whether it is recorded in Guesty yet. */
  payment?: { provider: string; reference: string; amount: number; currency: string; recorded: boolean };
  createdAt: string;
};

export interface Store {
  connectionByTokenHash(hash: string): Promise<Connection | null>;
  connection(id: string): Promise<Connection | null>;
  putConnection(c: Connection): Promise<void>;
  updateConnection(id: string, patch: Partial<Connection>): Promise<void>;
  deleteConnection(id: string): Promise<void>;
  /** False when the jti was already seen and has not expired. */
  rememberJti(jti: string, expiresAt: number): Promise<boolean>;
  putOffer(o: OfferRecord): Promise<void>;
  offer(id: string): Promise<OfferRecord | null>;
  putBooking(b: Booking): Promise<void>;
  booking(id: string): Promise<Booking | null>;
  updateBooking(id: string, patch: Partial<Booking>): Promise<void>;
  /**
   * Applies `patch` only if the booking is in one of `states` and, when `staleBefore` is given, has no claim newer
   * than it: atomic, so two instances cannot both take the same step. True when it applied.
   */
  transitionBooking(id: string, states: StoredBookingState[], patch: Partial<Booking>, staleBefore?: number): Promise<boolean>;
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
  async connectionByTokenHash(hash: string) {
    for (const c of this.connections.values()) if (c.tokenHash === hash) return structuredClone(c);
    return null;
  }
  async connection(id: string) {
    const c = this.connections.get(id);
    return c ? structuredClone(c) : null;
  }
  async putConnection(c: Connection) {
    this.connections.set(c.id, structuredClone(c));
  }
  async updateConnection(id: string, patch: Partial<Connection>) {
    const c = this.connections.get(id);
    if (c) this.connections.set(id, { ...c, ...structuredClone(patch) });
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
  async putBooking(b: Booking) {
    this.bookings.set(b.id, structuredClone(b));
  }
  async booking(id: string) {
    const b = this.bookings.get(id);
    return b ? structuredClone(b) : null;
  }
  async updateBooking(id: string, patch: Partial<Booking>) {
    const b = this.bookings.get(id);
    if (b) this.bookings.set(id, { ...b, ...structuredClone(patch) });
  }
  async transitionBooking(id: string, states: StoredBookingState[], patch: Partial<Booking>, staleBefore?: number) {
    const b = this.bookings.get(id);
    if (!b || !states.includes(b.state)) return false;
    if (staleBefore !== undefined && b.claimedAt !== undefined && b.claimedAt >= staleBefore) return false;
    this.bookings.set(id, { ...b, ...structuredClone(patch) });
    return true;
  }
}
