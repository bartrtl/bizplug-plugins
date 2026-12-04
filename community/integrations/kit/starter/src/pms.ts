/**
 * The client for Starter PMS's API: the one file that is all about the booking system. Each method is one question
 * the adapter asks. Rewrite their insides for your system, and write next to each which page of its documentation
 * says so; what they answer can stay as it is, so src/app.ts hardly changes.
 *
 * Starter PMS is imaginary. Its API, as test/helpers.ts answers it (amounts are decimals in the major unit):
 *
 *   Authorization: Bearer <the business's API key>
 *   GET    /v1/account                             { name, currency, check_in_time?, check_out_time? }
 *   GET    /v1/rooms                               [ { id, name, sleeps, bedrooms?, description? } ]
 *   GET    /v1/rooms/{id}/nights?from=&to=         [ { date, free, price?, min_nights? } ], `to` included
 *   GET    /v1/rooms/{id}/price?from=&to=&adults=&children=
 *                                                  { available: true, total, nights: [ { date, price } ], fees: [ { label, amount } ] }
 *                                                  { available: false, reason: "occupied" | "minimum_stay" | ... }
 *   POST   /v1/reservations                        201 { id, status: "held" | "requested", held_until? }   409: taken
 *   GET    /v1/reservations/{id}                   { id, status, held_until? }
 *   POST   /v1/reservations/{id}/confirm           { id, status: "confirmed" }                             409: hold over
 *   DELETE /v1/reservations/{id}                   { id, status: "cancelled" }                             409: confirmed
 */
import { AdapterError, type FetchLike } from "../../src/index.ts";

/**
 * BizPlug waits 8 seconds for a read call and 20 for a booking, and the kit answers 503 a little before that. Give
 * each call to the booking system less than its share: a quote here makes two calls one after the other.
 */
const READ_TIMEOUT_MS = 3_500;
const WRITE_TIMEOUT_MS = 12_000;
const RECONNECT = "Starter PMS refused the saved API key; connect the account again.";

export type Account = { name: string; currency: string; check_in_time?: string; check_out_time?: string };
export type Room = { id: string; name: string; sleeps: number; bedrooms?: number; description?: string };
/** One night of a room. `price` is for that night, in the account's currency, as the booking system writes it. */
export type Night = { date: string; free: boolean; price?: unknown; min_nights?: unknown };
/** `total` is everything the guest pays; `nights` and `fees` (cleaning, taxes) say what it is made of. */
export type Price = { available: true; total: unknown; nights: { date: string; price: unknown }[]; fees: { label: string; amount: unknown }[] } | { available: false; reason: string };
export type Reservation = { id: string; status: "held" | "requested" | "confirmed" | "cancelled" | "declined"; held_until?: string };
export type NewReservation = {
  room: string;
  from: string;
  to: string;
  adults: number;
  children: number;
  status: "held" | "requested";
  hold_minutes?: number;
  guest: { name: string; email: string; phone?: string };
  note: string;
};

/**
 * The booking system answered and said no (a 4xx): it did nothing. Where src/app.ts knows what a refusal means it
 * says so (a 409 for a reservation is "taken since the quote"); one nobody expected is a 503 to BizPlug.
 */
export class Refused extends AdapterError {
  /** The status the booking system answered with. */
  readonly answered: number;
  constructor(answered: number) {
    super("upstream_unavailable", `Starter PMS refused the request (${answered}).`);
    this.answered = answered;
  }
}

/** The booking system's rate limit (429): it did nothing with the request. */
export class RateLimited extends AdapterError {
  constructor(retryAfter: number) {
    super("upstream_unavailable", "Starter PMS's rate limit was reached; try again shortly.", retryAfter);
  }
}

const retryAfterOf = (res: Response) => {
  const n = Number(res.headers.get("retry-after"));
  return Number.isFinite(n) && n > 0 ? Math.min(Math.ceil(n), 600) : 60;
};
const record = (v: unknown): v is Record<string, unknown> => Boolean(v) && typeof v === "object" && !Array.isArray(v);
/** An answer that is not what the documentation says is never guessed at: the call fails, and BizPlug falls back. */
const broken = (what: string) => new AdapterError("upstream_unavailable", `Starter PMS's ${what} was not in the documented form.`);

/** Starter PMS's API address and how to reach it. */
export type PmsDeps = { api: string; fetch: FetchLike };

export class PmsClient {
  private readonly deps: PmsDeps;
  private readonly apiKey: string;
  /** `apiKey` is the business's own key, as its connection token carried it. */
  constructor(deps: PmsDeps, apiKey: string) {
    this.deps = deps;
    this.apiKey = apiKey;
  }

  /**
   * One call. It ends in one of three ways, and src/app.ts relies on telling them apart:
   *   - the answer, as JSON;
   *   - the booking system said no and did nothing: `unauthorized` (401), RateLimited (429), Refused (other 4xx);
   *   - it is not known what the booking system did: no answer in time, a 5xx, an answer that is not JSON.
   */
  private async call(method: "GET" | "POST" | "DELETE", path: string, body?: unknown): Promise<unknown> {
    let res: Response;
    try {
      res = await this.deps.fetch(`${this.deps.api}${path}`, {
        method,
        headers: { authorization: `Bearer ${this.apiKey}`, accept: "application/json", ...(body === undefined ? {} : { "content-type": "application/json" }) },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
        signal: AbortSignal.timeout(method === "GET" ? READ_TIMEOUT_MS : WRITE_TIMEOUT_MS),
        // Never followed: the business's key must not travel to another address.
        redirect: "manual",
      });
    } catch {
      throw new AdapterError("upstream_unavailable", "Starter PMS did not answer in time.");
    }
    // The key cannot be renewed: a refused one is the end of the connection, and BizPlug tells the business.
    if (res.status === 401) throw new AdapterError("unauthorized", RECONNECT);
    if (res.status === 429) throw new RateLimited(retryAfterOf(res));
    if (res.status >= 400 && res.status < 500) throw new Refused(res.status);
    if (!res.ok) throw new AdapterError("upstream_unavailable", `Starter PMS answered ${res.status}.`);
    try {
      return await res.json();
    } catch {
      throw new AdapterError("upstream_unavailable", "Starter PMS's answer was not JSON.");
    }
  }

  /** Whose account the key opens, and the one currency its prices are in. */
  async account(): Promise<Account> {
    const r = await this.call("GET", "/v1/account");
    if (!record(r) || typeof r.name !== "string" || typeof r.currency !== "string") throw broken("account");
    return { name: r.name, currency: r.currency, ...(typeof r.check_in_time === "string" ? { check_in_time: r.check_in_time } : {}), ...(typeof r.check_out_time === "string" ? { check_out_time: r.check_out_time } : {}) };
  }

  /** Every room of the account. A room that does not say its id, its name or how many it sleeps is left out. */
  async rooms(): Promise<Room[]> {
    const r = await this.call("GET", "/v1/rooms");
    if (!Array.isArray(r)) throw broken("list of rooms");
    return r.filter((x): x is Room => record(x) && typeof x.id === "string" && typeof x.name === "string" && Number.isInteger(x.sleeps));
  }

  /** One entry per night of a room, `from` to `to`, both included (YYYY-MM-DD). */
  async nights(roomId: string, from: string, to: string): Promise<Night[]> {
    const r = await this.call("GET", `/v1/rooms/${encodeURIComponent(roomId)}/nights?${new URLSearchParams({ from, to })}`);
    if (!Array.isArray(r)) throw broken("calendar");
    return r.filter((x): x is Night => record(x) && typeof x.date === "string" && typeof x.free === "boolean");
  }

  /** What a stay costs in all, as the booking system itself counts it: the adapter never adds up a price of its own. */
  async price(roomId: string, stay: { check_in: string; check_out: string; adults: number; children: number }): Promise<Price> {
    const q = new URLSearchParams({ from: stay.check_in, to: stay.check_out, adults: String(stay.adults), children: String(stay.children) });
    const r = await this.call("GET", `/v1/rooms/${encodeURIComponent(roomId)}/price?${q}`);
    if (record(r) && r.available === false) return { available: false, reason: typeof r.reason === "string" ? r.reason : "" };
    if (!record(r) || r.available !== true || !Array.isArray(r.nights) || !Array.isArray(r.fees)) throw broken("price");
    return {
      available: true,
      total: r.total,
      nights: r.nights.filter((x): x is { date: string; price: unknown } => record(x) && typeof x.date === "string"),
      fees: r.fees.filter((x): x is { label: string; amount: unknown } => record(x) && typeof x.label === "string"),
    };
  }

  /** A new reservation: a hold for a while, or a request the host answers. Refused(409) when a night was taken. */
  async reserve(input: NewReservation): Promise<Reservation> {
    const r = this.reservationOf(await this.call("POST", "/v1/reservations", input));
    if (r.status !== input.status) throw broken("reservation");
    return r;
  }

  async reservation(id: string): Promise<Reservation> {
    return this.reservationOf(await this.call("GET", `/v1/reservations/${encodeURIComponent(id)}`));
  }

  /** Turns a hold into a booking. Confirming a confirmed one answers it again. Refused(409) when the hold is over. */
  async confirm(id: string, payment: { reference: string; amount: number }): Promise<Reservation> {
    return this.reservationOf(await this.call("POST", `/v1/reservations/${encodeURIComponent(id)}/confirm`, { payment_reference: payment.reference, amount: payment.amount }));
  }

  /** Gives a hold back. Refused(409) when it is a confirmed booking by now. */
  async cancel(id: string): Promise<Reservation> {
    return this.reservationOf(await this.call("DELETE", `/v1/reservations/${encodeURIComponent(id)}`));
  }

  /** A reservation as documented: an id that is safe in an address and fits a booking id, and a hold with its end. */
  private reservationOf(r: unknown): Reservation {
    if (!record(r) || typeof r.id !== "string" || !/^[A-Za-z0-9._-]{1,40}$/.test(r.id) || !["held", "requested", "confirmed", "cancelled", "declined"].includes(r.status as string)) throw broken("reservation");
    const heldUntil = typeof r.held_until === "string" && !Number.isNaN(Date.parse(r.held_until)) ? r.held_until : undefined;
    if (r.status === "held" && !heldUntil) throw broken("reservation");
    return { id: r.id, status: r.status as Reservation["status"], ...(heldUntil ? { held_until: heldUntil } : {}) };
  }
}
