/**
 * Lodgify Public API client (https://docs.lodgify.com), one per connection. Access is the business's API key in the
 * `X-ApiKey` header; there is nothing to renew. v1 and v2 endpoints are mixed on purpose: for each call the version
 * whose documentation says what the answer means (README: Mapping).
 */
import { AdapterError } from "./errors.ts";
import { open } from "./seal.ts";
import type { Config } from "./config.ts";
import type { Connection } from "./store.ts";

export type FetchLike = (url: string, init: { method: string; headers: Record<string, string>; body?: string; signal?: AbortSignal; redirect?: "manual" }) => Promise<Response>;

/** Lodgify's error names by their published numbers (docs.lodgify.com/docs/error-codes). */
const CODE_NAMES: Record<number, string> = {
  666: "Unknown", 901: "NoRateDefined", 902: "MinStayRequired", 903: "BookingStatusUnknown", 904: "BookingMessageTypeNotAllowed", 905: "BookingNoRooms",
  906: "BookingCannotChangeStatus", 907: "EnquiryAlreadyUpgraded", 908: "BookingPaymentNotValid", 909: "ArrivalNotValid", 910: "DepartureNotValid",
  911: "PropertyNotAvailable", 920: "CaptchaInvalid", 930: "StripeError", 940: "ValidationError", 950: "PaymentError", 996: "ArgumentError", 997: "NotFound",
  998: "NotImplemented", 999: "NotAuthorized",
};

/** An error code as its name, whether Lodgify wrote the number or the name. Null when it is neither. */
export function codeName(code: unknown): string | null {
  if (typeof code === "number") return CODE_NAMES[code] ?? null;
  if (typeof code !== "string" || !code) return null;
  return /^\d+$/.test(code) ? (CODE_NAMES[Number(code)] ?? null) : /^[A-Za-z]{1,40}$/.test(code) ? code : null;
}

/** An answer Lodgify refused (4xx) that stay/1 has no word for; the caller decides what it means. */
export class LodgifyError extends Error {
  readonly status: number;
  /** Lodgify's error name (`MinStayRequired`), or null when the answer had none. */
  readonly code: string | null;
  constructor(status: number, code: string | null) {
    super(`Lodgify answered ${status}`);
    this.status = status;
    this.code = code;
  }
}

/** Lodgify did not answer: whether it acted on the request is not known. */
export class LodgifyTimeout extends AdapterError {
  constructor() {
    super("upstream_unavailable", "Lodgify did not answer in time.");
  }
}

/** Lodgify's rate limit (429): it did nothing with the request. */
export class LodgifyRateLimited extends AdapterError {
  constructor(retryAfter: number) {
    super("upstream_unavailable", "Lodgify's rate limit was reached; try again shortly.", retryAfter);
  }
}

/** BizPlug waits 8 seconds for a read call; a quote's Lodgify calls go out together, each with under half of that. */
const READ_TIMEOUT_MS = 3_500;
/** BizPlug waits 20 seconds for /v1/book: the one call that creates something gets longer, so it is not cut short. */
const WRITE_TIMEOUT_MS = 12_000;
const PAGE = 50;
const MAX_PAGES = 20;
const RECONNECT = "Lodgify refused the saved API key; connect the Lodgify account again.";

const retryAfterOf = (res: Response) => {
  const v = res.headers.get("retry-after");
  if (!v) return undefined;
  const n = Number(v);
  if (Number.isFinite(n)) return Math.max(1, Math.ceil(n));
  const at = Date.parse(v);
  return Number.isNaN(at) ? undefined : Math.max(1, Math.ceil((at - Date.now()) / 1000));
};

export type LodgifyProperty = {
  id: number;
  name?: string | null;
  description?: string | null;
  image_url?: string | null;
  currency_code?: string | null;
  is_active?: boolean;
  rooms?: { id?: unknown; name?: unknown }[] | null;
};
export type LodgifyRoom = {
  id: number;
  name?: string | null;
  description?: string | null;
  image_url?: string | null;
  max_people?: number;
  units?: number;
  bedrooms?: number;
  bathrooms?: number;
  pets_allowed?: boolean | null;
};
export type LodgifyPeriod = { period_start?: unknown; period_end?: unknown; is_available?: unknown; available?: unknown };
export type LodgifyRate = { date?: unknown; is_default?: unknown; prices?: { min_stay?: unknown; max_stay?: unknown; price_per_day?: unknown }[] | null };
export type LodgifySettings = { check_in_hour?: unknown; check_out_hour?: unknown; currency_code?: unknown };

export type LodgifyDeps = { cfg: Config; fetch: FetchLike };

export class LodgifyClient {
  private readonly deps: LodgifyDeps;
  private readonly conn: Connection;
  constructor(deps: LodgifyDeps, conn: Connection) {
    this.deps = deps;
    this.conn = conn;
  }

  private async call<T>(method: "GET" | "POST", path: string, body?: unknown): Promise<T> {
    // A key that cannot be opened (sealed with another CONNECTION_SECRET_KEY) is a dead connection, not a slow Lodgify.
    let key: string;
    try {
      key = open(this.conn.apiKey, this.deps.cfg.sealKey);
    } catch {
      throw new AdapterError("unauthorized", "The saved Lodgify API key cannot be read; connect the Lodgify account again.");
    }
    let res: Response;
    try {
      res = await this.deps.fetch(`${this.deps.cfg.lodgifyApi}${path}`, {
        method,
        headers: { "x-apikey": key, accept: "application/json", ...(body === undefined ? {} : { "content-type": "application/json" }) },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
        signal: AbortSignal.timeout(method === "POST" ? WRITE_TIMEOUT_MS : READ_TIMEOUT_MS),
        // Never followed: the API key must not travel to another address.
        redirect: "manual",
      });
    } catch {
      throw new LodgifyTimeout();
    }
    const text = await res.text().catch(() => "");
    let json: unknown = null;
    try {
      json = text ? JSON.parse(text) : null;
    } catch {
      json = undefined;
    }
    if (res.ok) {
      if (json === undefined || json === null) throw new AdapterError("upstream_unavailable", "Lodgify's answer was not JSON.");
      return json as T;
    }
    // An API key cannot be renewed: a refused one is the end of the connection.
    if (res.status === 401) throw new AdapterError("unauthorized", RECONNECT);
    if (res.status === 429) throw new LodgifyRateLimited(retryAfterOf(res) ?? 60);
    if (res.status >= 500 || res.status < 400) throw new AdapterError("upstream_unavailable", `Lodgify answered ${res.status}.`, retryAfterOf(res));
    // A refusal that is not Lodgify's own error object (a firewall's page, a proxy) says nothing about the API key.
    if (!json || typeof json !== "object" || Array.isArray(json)) throw new AdapterError("upstream_unavailable", `Lodgify answered ${res.status} without its error object.`);
    throw new LodgifyError(res.status, codeName((json as { code?: unknown } | null | undefined)?.code));
  }

  /** Every property of the account, at most 1,000 (20 pages of 50). */
  async properties(): Promise<LodgifyProperty[]> {
    const all: LodgifyProperty[] = [];
    for (let page = 1; page <= MAX_PAGES; page++) {
      const r = await this.call<{ items?: unknown }>("GET", `/v2/properties?page=${page}&size=${PAGE}`);
      if (!Array.isArray(r.items)) throw new AdapterError("upstream_unavailable", "Lodgify's list of properties was not in the documented form.");
      for (const p of r.items) if (p && typeof p === "object" && Number.isSafeInteger((p as LodgifyProperty).id) && (p as LodgifyProperty).id > 0) all.push(p as LodgifyProperty);
      if (r.items.length < PAGE) break;
    }
    return all;
  }

  /** One property, as the list gives it. */
  async property(propertyId: number): Promise<LodgifyProperty> {
    const r = await this.call<unknown>("GET", `/v2/properties/${propertyId}`);
    if (!r || typeof r !== "object" || Array.isArray(r) || (r as LodgifyProperty).id !== propertyId) throw new AdapterError("upstream_unavailable", "Lodgify's property was not in the documented form.");
    return r as LodgifyProperty;
  }

  async rooms(propertyId: number): Promise<LodgifyRoom[]> {
    const r = await this.call<unknown>("GET", `/v2/properties/${propertyId}/rooms`);
    if (!Array.isArray(r)) throw new AdapterError("upstream_unavailable", "Lodgify's list of room types was not in the documented form.");
    return r.filter((x): x is LodgifyRoom => Boolean(x) && typeof x === "object" && Number.isSafeInteger((x as LodgifyRoom).id) && (x as LodgifyRoom).id > 0);
  }

  /** Availability periods of one room type, `from` to `to` inclusive (YYYY-MM-DD). */
  async availability(propertyId: number, roomTypeId: number, from: string, to: string): Promise<LodgifyPeriod[]> {
    const q = new URLSearchParams({ periodStart: from, periodEnd: to });
    const r = await this.call<unknown>("GET", `/v1/availability/${propertyId}/${roomTypeId}?${q}`);
    if (!Array.isArray(r)) throw new AdapterError("upstream_unavailable", "Lodgify's availability was not in the documented form.");
    return r.filter((x): x is LodgifyPeriod => Boolean(x) && typeof x === "object");
  }

  /** Nightly rates of one room type, `from` to `to` inclusive (YYYY-MM-DD), with the default rate. */
  async rates(propertyId: number, roomTypeId: number, from: string, to: string): Promise<LodgifyRate[]> {
    const q = new URLSearchParams({ houseId: String(propertyId), roomTypeId: String(roomTypeId), startDate: from, endDate: to });
    const r = await this.call<unknown>("GET", `/v1/rates/calendar?${q}`);
    if (!Array.isArray(r)) throw new AdapterError("upstream_unavailable", "Lodgify's rates were not in the documented form.");
    return r.filter((x): x is LodgifyRate => Boolean(x) && typeof x === "object");
  }

  async settings(propertyId: number): Promise<LodgifySettings> {
    const r = await this.call<unknown>("GET", `/v2/rates/settings?houseId=${propertyId}`);
    if (!r || typeof r !== "object" || Array.isArray(r)) throw new AdapterError("upstream_unavailable", "Lodgify's rate settings were not in the documented form.");
    return r as LodgifySettings;
  }

  /** Lodgify's quotes for a stay, one per rate plan. The parameters are written as the reference's own example. */
  async quote(propertyId: number, roomTypeId: number, checkIn: string, checkOut: string, adults: number, children: number): Promise<unknown[]> {
    const q = new URLSearchParams({ arrival: checkIn, departure: checkOut });
    q.set("roomTypes[0].Id", String(roomTypeId));
    q.set("roomTypes[0].guest_breakdown.adults", String(adults));
    q.set("roomTypes[0].guest_breakdown.children", String(children));
    const r = await this.call<unknown>("GET", `/v1/quote/${propertyId}?${q}`);
    if (!Array.isArray(r)) throw new AdapterError("upstream_unavailable", "Lodgify's quote was not in the documented form.");
    return r;
  }

  /** A new enquiry in the host's Lodgify inbox. Answers its id. */
  async createEnquiry(body: Record<string, unknown>): Promise<number> {
    const r = await this.call<unknown>("POST", "/v1/reservation/enquiry", body);
    if (!Number.isSafeInteger(r) || (r as number) <= 0) throw new AdapterError("upstream_unavailable", "Lodgify created the enquiry but its answer had no id.");
    return r as number;
  }

  async enquiry(id: number): Promise<{ status?: unknown; upgraded_booking_id?: unknown; is_deleted?: unknown }> {
    const r = await this.call<unknown>("GET", `/v1/reservation/enquiry/${id}`);
    if (!r || typeof r !== "object" || Array.isArray(r)) throw new AdapterError("upstream_unavailable", "Lodgify's enquiry was not in the documented form.");
    return r as Record<string, unknown>;
  }

  async booking(id: number): Promise<{ status?: unknown; is_deleted?: unknown }> {
    const r = await this.call<unknown>("GET", `/v1/reservation/booking/${id}`);
    if (!r || typeof r !== "object" || Array.isArray(r)) throw new AdapterError("upstream_unavailable", "Lodgify's booking was not in the documented form.");
    return r as Record<string, unknown>;
  }
}
