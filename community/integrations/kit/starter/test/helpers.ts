/**
 * A stand-in for Starter PMS that answers `fetch` the way its API does (src/pms.ts lists the calls), and the adapter
 * wired to it, with BizPlug's side played by the kit's caller. No network and no account: `npm test` and
 * `npm run demo` run on this. Make it answer as your booking system's documentation says, mistakes included.
 */
import { generateKeyPairSync, randomBytes } from "node:crypto";
import { DAY_MS, MemoryKv, createCaller, dayNumber, isoDay, isoSeconds, type Env, type FetchLike, type Kv } from "../../src/index.ts";
import { createAdapter } from "../src/app.ts";

export const NOW = Date.parse("2027-03-01T12:00:00Z");
export const BASE = "https://starter.adapter.example";
export const API = "https://api.starter.example";
export const KEY = "starter-key-good";
/** Monday to Thursday: three nights of the villa at 240.00, cleaning 60.00, tourist tax 1.50 a night for each adult. */
export const STAY = { unit: "villa", check_in: "2027-04-12", check_out: "2027-04-15", adults: 2, children: 1 };
export const STAY_TOTAL = 78900;

export type Call = { method: string; path: string; query: URLSearchParams; body?: Record<string, unknown>; key: string };
type Held = { id: string; room: string; from: string; to: string; status: "held" | "requested" | "confirmed" | "cancelled" | "declined"; held_until?: string; payment_reference?: string };

const ROOMS = [
  // Amounts in cents here; the API answers decimals (240, 95.5), as many booking systems do.
  { id: "villa", name: "Villa Azul", sleeps: 6, bedrooms: 3, description: "<p>Three bedrooms <b>above</b> the bay.</p>", nightly: 24000, cleaning: 6000, min_nights: 2 },
  { id: "studio", name: "Garden studio", sleeps: 2, bedrooms: 1, description: "", nightly: 9550, cleaning: 2500, min_nights: 1 },
];
const TAX_A_NIGHT = 150;

/** `on` may answer any call itself (an error, a slow answer, another shape); `keys` are the API keys it knows. */
export function fakePms(opts: { now?: () => number; keys?: string[]; currency?: string; on?: (c: Call) => Response | undefined | Promise<Response | undefined> } = {}) {
  const now = opts.now ?? Date.now;
  const keys = new Set(opts.keys ?? [KEY]);
  const calls: Call[] = [];
  const reservations = new Map<string, Held>();
  let next = 1001;
  const ok = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
  const no = (status: number, message: string) => ok({ error: message }, status);
  const live = (r: Held) => r.status === "confirmed" || r.status === "requested" || (r.status === "held" && Date.parse(r.held_until!) > now());
  const taken = (room: string, day: number) => [...reservations.values()].some((r) => live(r) && r.room === room && day >= dayNumber(r.from) && day < dayNumber(r.to));
  /** Saturdays cost a fifth more. */
  const rate = (room: (typeof ROOMS)[number], day: number) => (new Date(day * DAY_MS).getUTCDay() === 6 ? Math.round(room.nightly * 1.2) : room.nightly);
  const shown = (r: Held) => ({ id: r.id, status: r.status, ...(r.held_until ? { held_until: r.held_until } : {}) });

  const fetch: FetchLike = async (url, init) => {
    const u = new URL(url);
    const call: Call = { method: init.method, path: u.pathname, query: u.searchParams, key: (init.headers.authorization ?? "").replace(/^Bearer /, ""), ...(init.body ? { body: JSON.parse(init.body) } : {}) };
    calls.push(call);
    const custom = await opts.on?.(call);
    if (custom) return custom;
    if (u.origin !== API) return no(404, "Not this API.");
    if (!keys.has(call.key)) return no(401, "Unknown API key.");
    const p = u.pathname;
    if (p === "/v1/account") return ok({ name: "Casa Azul", currency: opts.currency ?? "EUR", check_in_time: "15:00", check_out_time: "11:00" });
    if (p === "/v1/rooms") return ok(ROOMS.map(({ id, name, sleeps, bedrooms, description }) => ({ id, name, sleeps, bedrooms, description })));

    const about = /^\/v1\/rooms\/([^/]+)\/(nights|price)$/.exec(p);
    if (about) {
      const room = ROOMS.find((r) => r.id === decodeURIComponent(about[1]));
      const from = dayNumber(u.searchParams.get("from"));
      const to = dayNumber(u.searchParams.get("to"));
      if (!room) return no(404, "No such room.");
      if (Number.isNaN(from) || Number.isNaN(to)) return no(422, "from and to are dates.");
      if (about[2] === "nights") {
        const out = [];
        for (let d = from; d <= to; d++) out.push({ date: isoDay(d), free: !taken(room.id, d), price: rate(room, d) / 100, min_nights: room.min_nights });
        return ok(out);
      }
      const adults = Number(u.searchParams.get("adults"));
      const children = Number(u.searchParams.get("children"));
      const nights = [];
      for (let d = from; d < to; d++) nights.push({ day: d, cents: rate(room, d) });
      if (adults + children > room.sleeps) return ok({ available: false, reason: "too_many_guests" });
      if (nights.length < room.min_nights) return ok({ available: false, reason: "minimum_stay" });
      if (nights.some((n) => taken(room.id, n.day))) return ok({ available: false, reason: "occupied" });
      const tax = TAX_A_NIGHT * adults * nights.length;
      return ok({
        available: true,
        total: (nights.reduce((sum, n) => sum + n.cents, 0) + room.cleaning + tax) / 100,
        nights: nights.map((n) => ({ date: isoDay(n.day), price: n.cents / 100 })),
        fees: [{ label: "Cleaning", amount: room.cleaning / 100 }, { label: "Tourist tax", amount: tax / 100 }],
      });
    }

    if (p === "/v1/reservations" && init.method === "POST") {
      const b = call.body ?? {};
      const room = ROOMS.find((r) => r.id === b.room);
      if (!room || Number.isNaN(dayNumber(b.from)) || Number.isNaN(dayNumber(b.to))) return no(422, "A room and dates are required.");
      for (let d = dayNumber(b.from); d < dayNumber(b.to); d++) if (taken(room.id, d)) return no(409, "A night is taken.");
      const hold = b.status === "held";
      const r: Held = { id: `R${next++}`, room: room.id, from: b.from as string, to: b.to as string, status: hold ? "held" : "requested", ...(hold ? { held_until: isoSeconds(now() + Number(b.hold_minutes ?? 30) * 60_000) } : {}) };
      reservations.set(r.id, r);
      return ok(shown(r), 201);
    }
    const one = /^\/v1\/reservations\/([^/]+)(\/confirm)?$/.exec(p);
    const r = one ? reservations.get(decodeURIComponent(one[1])) : undefined;
    if (one && !r) return no(404, "No such reservation.");
    if (r && one![2] && init.method === "POST") {
      if (r.status === "held" && live(r)) {
        r.status = "confirmed";
        r.payment_reference = String(call.body?.payment_reference ?? "");
      }
      return r.status === "confirmed" ? ok(shown(r)) : no(409, "The hold is over.");
    }
    if (r && init.method === "GET") return ok(shown(r));
    if (r && init.method === "DELETE") {
      if (r.status === "confirmed") return no(409, "A confirmed reservation is cancelled in Starter PMS.");
      r.status = "cancelled";
      return ok(shown(r));
    }
    return no(404, "No such call.");
  };

  /** The calls made so far to paths that contain `part`. */
  const to = (part: string) => calls.filter((c) => c.path.includes(part));
  return { fetch, calls, to, reservations, revoke: (key: string) => keys.delete(key) };
}

/** The key that plays BizPlug's in these tests. */
const bizplugKey = generateKeyPairSync("ed25519").privateKey;

/** One deployment's two secrets. Instances given the same ones are one deployment, as several machines would be. */
export const secrets = (): Env => ({
  ADAPTER_SIGNING_KEY: generateKeyPairSync("ed25519").privateKey.export({ format: "der", type: "pkcs8" }).toString("base64"),
  CONNECTION_SECRET_KEY: randomBytes(32).toString("base64"),
});

/** A clock tests move by hand. */
export function clock(start = NOW) {
  let t = start;
  return { now: () => t, advance: (ms: number) => (t += ms) };
}

/** The adapter on the stand-in, and `bizplug` to call it as BizPlug does: every request signed, nothing on the network. */
export function makeApp(opts: { env?: Env; store?: Kv; pms?: ReturnType<typeof fakePms>; time?: ReturnType<typeof clock> } = {}) {
  const time = opts.time ?? clock();
  const pms = opts.pms ?? fakePms({ now: time.now });
  const memory = new MemoryKv(time.now);
  const store = opts.store ?? memory;
  const trusted = createCaller({ baseUrl: BASE, listing: "starter", key: bizplugKey, kid: "bizplug-test" });
  const env: Env = { ADAPTER_BASE_URL: BASE, ...secrets(), BIZPLUG_KEYS_JSON: JSON.stringify(trusted.jwks), ...opts.env };
  const made = createAdapter(env, { store, fetch: pms.fetch, now: time.now });
  const bizplug = createCaller({ baseUrl: BASE, listing: made.cfg.listingId, key: bizplugKey, kid: "bizplug-test", handle: made.handle, now: time.now });
  /** Connects a business and answers its connection token. */
  const connect = async (fields: Record<string, string> = {}) => {
    const r = await bizplug.call("POST", "/v1/connect", { body: { fields: { api_key: KEY, ...fields } } });
    if (r.status !== 200) throw new Error(`connect answered ${r.status}: ${r.text}`);
    return r.json.connection_token as string;
  };
  return { ...made, env, pms, store, memory, time, bizplug, connect };
}
