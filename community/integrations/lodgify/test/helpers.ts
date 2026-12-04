import { createHash, generateKeyPairSync, randomBytes, randomUUID } from "node:crypto";
import { MemoryKv, publicJwk, signJws, type Env, type Kv } from "../../kit/src/index.ts";
import { createLodgify } from "../src/app.ts";

export const NOW = Date.parse("2027-03-01T12:00:00Z");
export const BASE = "https://lodgify.adapter.example";
/** Casa Azul: one property, one room type. */
export const UNIT = "501-901";
export const HOTEL_ROOM = "502-903";
export const KEY = "lodgify-key-good";

/** BizPlug's own key pair, as the adapter would fetch it from bizplug-keys.json. */
const bizplug = generateKeyPairSync("ed25519").privateKey;
const bizplugJwk = publicJwk(bizplug, "bizplug-test");
const stranger = generateKeyPairSync("ed25519").privateKey;

export function bizplugSignature(method: string, path: string, body = "", over: Record<string, unknown> = {}, at = NOW, opts: { typ?: string; byStranger?: boolean; base?: string } = {}) {
  const iat = Math.floor(at / 1000);
  const base = opts.base ?? BASE;
  return signJws(
    { iss: "https://www.bizplug.ai", aud: base, htm: method, htu: `${base}${path}`, body_sha256: createHash("sha256").update(body).digest("base64url"), iat, exp: iat + 60, jti: randomUUID(), listing: "lodgify", ...over },
    opts.byStranger ? stranger : bizplug,
    "bizplug-test",
    opts.typ ?? "bizplug-request+jwt",
  );
}

export type Call = { method: string; url: string; path: string; query: URLSearchParams; body?: unknown; key?: string };
export type Period = { period_start: string; period_end: string; is_available: boolean; available?: number };

export const PROPERTIES = [
  { id: 501, name: "Casa Azul", description: "<p>Three-bedroom villa <b>above</b> the bay.</p>", image_url: "//l.icdbcdn.com/oh/casa-azul.jpg", currency_code: "EUR", is_active: true, rooms: [{ id: 901, name: "Casa Azul" }] },
  { id: 502, name: "Hotel Sol", description: "A small hotel.", image_url: "https://cdn.example/sol.jpg", currency_code: "EUR", is_active: true, rooms: [{ id: 902, name: "Double" }, { id: 903, name: "Family room" }] },
  { id: 503, name: "Old Barn", currency_code: "EUR", is_active: false, rooms: [{ id: 904, name: "Old Barn" }] },
  { id: 504, name: "No Capacity", currency_code: "EUR", is_active: true, rooms: [{ id: 905, name: "No Capacity" }] },
];
export const ROOMS: Record<number, unknown[]> = {
  501: [{ id: 901, name: "Casa Azul", description: null, image_url: null, max_people: 6, units: 1, bedrooms: 3, bathrooms: 2, pets_allowed: false }],
  502: [
    { id: 902, name: "Double", description: "A double room.", max_people: 2, units: 4, bedrooms: 1, bathrooms: 1, pets_allowed: true },
    { id: 903, name: "Family room", description: "", max_people: 4, units: 2, bedrooms: 2, bathrooms: 1, pets_allowed: null },
  ],
  503: [{ id: 904, name: "Old Barn", max_people: 3, units: 1 }],
  504: [{ id: 905, name: "No Capacity", max_people: 0, units: 1 }],
};
export const QUOTE = {
  rate_type: { name: "Standard" },
  currency: "EUR",
  rent: 241,
  discount: 0,
  fees: [{ type: "Cleaning", name: "Cleaning fee", value: 40 }],
  add_ons: [],
  taxes: 12.05,
  security_deposit: 0,
  reservation_deposit: 50,
  total: 293.05,
  warnings: [],
};
export const RATES = [{ date: null, is_default: true, prices: [{ min_stay: 2, max_stay: 30, price_per_day: 120.5 }] }];
export const lodgifyError = (status: number, code: unknown, message = "Refused.") => new Response(JSON.stringify({ message, code, correlation_id: "c", event_id: "e" }), { status, headers: { "content-type": "application/json" } });

/** A Lodgify that answers from the documented schemas. `periods` decides the availability; `on` can answer any call itself. */
export function fakeLodgify(
  opts: {
    properties?: unknown[];
    rooms?: Record<number, unknown[]>;
    periods?: (from: string, to: string, c: Call) => Period[] | unknown;
    rates?: unknown;
    settings?: unknown;
    quote?: unknown;
    keys?: string[];
    enquiries?: Record<number, Record<string, unknown>>;
    bookings?: Record<number, Record<string, unknown>>;
    on?: (c: Call) => Response | undefined | Promise<Response | undefined>;
  } = {},
) {
  const calls: Call[] = [];
  const keys = new Set(opts.keys ?? [KEY]);
  const enquiries: Record<number, Record<string, unknown>> = { ...(opts.enquiries ?? {}) };
  const bookings: Record<number, Record<string, unknown>> = { ...(opts.bookings ?? {}) };
  let nextEnquiry = 7001;
  const ok = (b: unknown, status = 200) => new Response(JSON.stringify(b), { status, headers: { "content-type": "application/json" } });
  const fetch = async (url: string, init: { method: string; body?: string; headers?: Record<string, string> }) => {
    const u = new URL(url);
    if (u.href === "https://www.bizplug.ai/.well-known/bizplug-keys.json") return ok({ keys: [bizplugJwk] });
    const call: Call = { method: init.method, url, path: u.pathname, query: u.searchParams, body: init.body ? JSON.parse(init.body) : undefined, key: init.headers?.["x-apikey"] };
    calls.push(call);
    const custom = await opts.on?.(call);
    if (custom) return custom;
    if (u.origin !== "https://api.lodgify.com") return ok({ message: "not in fake" }, 404);
    if (!keys.has(call.key ?? "")) return lodgifyError(401, 999, "Authorization has been denied for this request.");
    const p = u.pathname;
    if (p === "/v2/properties") {
      const all = opts.properties ?? PROPERTIES;
      const size = Number(u.searchParams.get("size"));
      const page = Number(u.searchParams.get("page"));
      return ok({ items: all.slice((page - 1) * size, page * size) });
    }
    const one = /^\/v2\/properties\/(\d+)$/.exec(p);
    if (one) {
      const found = ((opts.properties ?? PROPERTIES) as { id: number }[]).find((x) => x.id === Number(one[1]));
      return found ? ok(found) : lodgifyError(404, 997);
    }
    const rooms = /^\/v2\/properties\/(\d+)\/rooms$/.exec(p);
    if (rooms) {
      const list = (opts.rooms ?? ROOMS)[Number(rooms[1])];
      return list ? ok(list) : lodgifyError(404, 997);
    }
    const avail = /^\/v1\/availability\/(\d+)\/(\d+)$/.exec(p);
    if (avail) {
      const from = u.searchParams.get("periodStart")!;
      const to = u.searchParams.get("periodEnd")!;
      const periods = opts.periods ? opts.periods(from, to, call) : [{ period_start: `${from}T00:00:00`, period_end: `${to}T00:00:00`, is_available: true, available: 1 }];
      return ok(Array.isArray(periods) ? periods.map((x) => ({ property_id: Number(avail[1]), room_type_id: Number(avail[2]), total_units: 1, ...x })) : periods);
    }
    if (p === "/v1/rates/calendar") return ok(opts.rates ?? RATES);
    if (p === "/v2/rates/settings") return ok(opts.settings ?? { bookability: 1, check_in_hour: 15, check_out_hour: 11, currency_code: "EUR" });
    if (/^\/v1\/quote\/\d+$/.test(p)) return ok(opts.quote ?? [QUOTE]);
    if (p === "/v1/reservation/enquiry" && init.method === "POST") {
      const id = nextEnquiry++;
      enquiries[id] = { id, type: "Enquiry", status: "Open", is_deleted: false };
      return ok(id, 201);
    }
    const enquiry = /^\/v1\/reservation\/enquiry\/(\d+)$/.exec(p);
    if (enquiry) return enquiries[Number(enquiry[1])] ? ok(enquiries[Number(enquiry[1])]) : lodgifyError(404, 997);
    const booking = /^\/v1\/reservation\/booking\/(\d+)$/.exec(p);
    if (booking) return bookings[Number(booking[1])] ? ok(bookings[Number(booking[1])]) : lodgifyError(404, 997);
    return lodgifyError(404, 997);
  };
  const to = (part: string) => calls.filter((c) => c.path.includes(part));
  return { fetch, calls, to, enquiries, bookings, revoke: (k: string) => keys.delete(k) };
}

/** One deployment's two secrets. Instances given the same ones are one deployment, as several machines would be. */
export const secrets = (): Env => ({
  ADAPTER_SIGNING_KEY: generateKeyPairSync("ed25519").privateKey.export({ format: "der", type: "pkcs8" }).toString("base64"),
  CONNECTION_SECRET_KEY: randomBytes(32).toString("base64"),
});

/** A store that also shows what it holds, so a test can say what the adapter kept. */
export function watchedStore(now: () => number) {
  const kept = new Map<string, string>();
  const inner = new MemoryKv(now);
  const store: Kv = {
    durable: false,
    kind: "memory",
    get: (k) => inner.get(k),
    set: (k, v, ttl) => (kept.set(k, v), inner.set(k, v, ttl)),
    add: async (k, v, ttl) => {
      const added = await inner.add(k, v, ttl);
      if (added) kept.set(k, v);
      return added;
    },
    delete: (k) => (kept.delete(k), inner.delete(k)),
  };
  /** Every key and value ever written and not deleted, as one text. */
  const text = () => JSON.stringify([...kept]);
  /** The keys written, without the adapter's own prefix and without the used request signatures. */
  const keys = () => [...kept.keys()].map((k) => k.replace(/^lodgify:/, "")).filter((k) => !k.startsWith("jti:"));
  return { store, kept, text, keys };
}

export function makeApp(lodgify = fakeLodgify(), env: Env = {}, deadlines?: { read: number; write: number }, share: { store?: Kv; now?: () => number } = {}) {
  let now = NOW;
  const clock = share.now ?? (() => now);
  const watched = watchedStore(clock);
  const store = share.store ?? watched.store;
  const { handle, cfg, kit } = createLodgify({ ADAPTER_BASE_URL: BASE, ...secrets(), ...env }, { store, fetch: lodgify.fetch as never, now: clock, ...(deadlines ? { deadlines } : {}) });
  const base = cfg.baseUrl.toString().replace(/\/$/, "");
  const prefix = cfg.baseUrl.pathname.replace(/\/$/, "");
  /** One call as BizPlug makes it: every one signed. `headers` may replace the signature, or take it away with "". */
  const call = async (method: string, path: string, body?: unknown, headers: Record<string, string> = {}) => {
    const text = body === undefined ? "" : JSON.stringify(body);
    const all: Record<string, string> = { "content-type": "application/json", "bizplug-signature": bizplugSignature(method, path, text, {}, clock(), { base }), ...headers };
    if (!all["bizplug-signature"]) delete all["bizplug-signature"];
    const res = await handle(new Request(`http://localhost${prefix}${path}`, { method, headers: all, body: text || undefined }));
    return { status: res.status, headers: res.headers, json: res.headers.get("content-type")?.includes("json") ? await res.json() : null };
  };
  /** A connection made with an API key. */
  const connect = async (fields: Record<string, string> = {}) => {
    const r = await call("POST", "/v1/connect", { fields: { api_key: KEY, ...fields } });
    if (r.status !== 200) throw new Error(`connect answered ${r.status}: ${JSON.stringify(r.json)}`);
    return r.json.connection_token as string;
  };
  /** A browser GET: status, where it is sent and the page's text. `path` may be a whole address on this adapter. */
  const browse = async (path: string) => {
    const res = await handle(new Request(`http://localhost${prefix}${path.startsWith(base) ? path.slice(base.length) : path}`));
    return { status: res.status, location: res.headers.get("location"), text: await res.text() };
  };
  return { cfg, kit, store, watched, handle, call, connect, browse, lodgify, clock, advance: (ms: number) => (now += ms) };
}

export const auth = (token: string) => ({ authorization: `Bearer ${token}` });
export const STAY = { unit: UNIT, check_in: "2027-03-12", check_out: "2027-03-14", adults: 2, children: 1 };
/** The payload of a compact JWS, unchecked. */
export const payloadOf = (jws: string) => JSON.parse(Buffer.from(jws.split(".")[1], "base64url").toString());
