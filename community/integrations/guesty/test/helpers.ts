import { createHash, generateKeyPairSync, randomBytes, randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { MemoryKv, publicJwk, signJws, type Env, type Kv } from "../../kit/src/index.ts";
import { createGuesty } from "../src/app.ts";

export const NOW = Date.parse("2027-03-01T12:00:00Z");
export const BASE = "https://guesty.adapter.example";
/** Villa Azul: the one active, listed listing of the account in test/fixtures/listings.json. */
export const UNIT = "66afac773445df0013074d3b";
/** The Open API client the stand-in knows. */
export const CLIENT_ID = "guesty-client-id-1";
export const CLIENT_SECRET = "guesty-client-secret-1";
export const CLIENT = { client_id: CLIENT_ID, client_secret: CLIENT_SECRET };
export const STAY = { unit: UNIT, check_in: "2027-03-12", check_out: "2027-03-15", adults: 2, children: 1 };
export const GUEST = { name: "Ana Maria Silva", email: "ana@example.com", phone: "+351 912 000 111" };
export const PAYMENT = { provider: "stripe", reference: "pi_3QxBizPlug0001", amount: 43912, currency: "USD" };
export const fixture = (name: string) => JSON.parse(readFileSync(new URL(`./fixtures/${name}`, import.meta.url), "utf8"));

/** BizPlug's own key pair, as the adapter would fetch it from bizplug-keys.json. */
const bizplug = generateKeyPairSync("ed25519").privateKey;
const bizplugJwk = publicJwk(bizplug, "bizplug-test");
const stranger = generateKeyPairSync("ed25519").privateKey;

export function bizplugSignature(method: string, path: string, body = "", over: Record<string, unknown> = {}, at = NOW, opts: { typ?: string; byStranger?: boolean; base?: string } = {}) {
  const iat = Math.floor(at / 1000);
  const base = opts.base ?? BASE;
  return signJws(
    { iss: "https://www.bizplug.ai", aud: base, htm: method, htu: `${base}${path}`, body_sha256: createHash("sha256").update(body).digest("base64url"), iat, exp: iat + 60, jti: randomUUID(), listing: "guesty", ...over },
    opts.byStranger ? stranger : bizplug,
    "bizplug-test",
    opts.typ ?? "bizplug-request+jwt",
  );
}

/** One request the adapter made: `token` is the bearer it called Guesty with. */
export type Call = { method: string; url: string; path: string; body?: unknown; token?: string };

const DAY_MS = 86_400_000;
const NIGHT = 116.4;

/** Guesty's answer to a quote. The recorded one for its own dates; for any other stay, the same plan priced for the nights asked. */
function quoteFor(checkIn: string, checkOut: string) {
  const q = fixture("quote.json");
  if (checkIn === q.checkInDateLocalized && checkOut === q.checkOutDateLocalized) return q;
  const nights: string[] = [];
  for (let n = Date.parse(`${checkIn}T00:00:00Z`); n < Date.parse(`${checkOut}T00:00:00Z`); n += DAY_MS) nights.push(new Date(n).toISOString().slice(0, 10));
  const fare = Math.round(nights.length * NIGHT * 100) / 100;
  const tax = Math.round((fare + 50) * 10) / 100;
  const plan = q.rates.ratePlans[1];
  plan.days = nights.map((date) => ({ date, price: NIGHT, currency: "USD" }));
  const money = plan.money.money;
  money.invoiceItems[0].amount = fare;
  money.invoiceItems[2].amount = tax;
  money.nightlyRateInvoiceItems[0].nightsBreakdown = nights.map((date) => ({ date, basePrice: NIGHT }));
  money.subTotalPrice = Math.round((fare + 50) * 100) / 100;
  money.totalTaxes = tax;
  return { ...q, checkInDateLocalized: checkIn, checkOutDateLocalized: checkOut };
}

/**
 * A Guesty that answers from fixtures. It gives tokens only to the client it knows and takes calls only with a token
 * it gave. `days` decides each date's calendar entry; `on` can answer any call itself.
 */
export function fakeGuesty(
  opts: {
    days?: (date: string) => Record<string, unknown> | null;
    /** Answer every token request with this status (429: the day's tokens are spent). */
    tokenStatus?: number;
    /** The client ids that get a token, each with its secret (or the secrets it takes, when it has several). */
    clients?: Record<string, string | string[]>;
    on?: (c: Call) => Response | undefined | Promise<Response | undefined>;
  } = {},
) {
  const calls: Call[] = [];
  const issued = new Set<string>();
  /** Reservation id to status. Ids count up, so a test can tell them apart. */
  const reservations = new Map<string, string>();
  const clients = opts.clients ?? { [CLIENT_ID]: CLIENT_SECRET };
  const days = opts.days ?? ((date: string) => ({ date, price: 120, currency: "USD", minNights: 2, status: "available", cta: false, ctd: false }));
  const ok = (b: unknown, status = 200) => new Response(JSON.stringify(b), { status, headers: { "content-type": "application/json" } });
  const fetch = async (url: string, init: { method: string; body?: string; headers?: Record<string, string> }) => {
    const u = new URL(url);
    if (u.href === "https://www.bizplug.ai/.well-known/bizplug-keys.json") return ok({ keys: [bizplugJwk] });
    const token = /^Bearer (.+)$/.exec(init.headers?.authorization ?? "")?.[1];
    const call: Call = { method: init.method, url, path: u.pathname, body: init.body && init.method !== "GET" ? (u.pathname === "/oauth2/token" ? init.body : JSON.parse(init.body)) : undefined, ...(token ? { token } : {}) };
    calls.push(call);
    const custom = await opts.on?.(call);
    if (custom) return custom;
    if (u.origin !== "https://open-api.guesty.com") return ok({ message: "not in fake" }, 404);
    if (u.pathname === "/oauth2/token") {
      if (opts.tokenStatus) return ok({ error: opts.tokenStatus === 429 ? "too_many_requests" : "invalid_client" }, opts.tokenStatus);
      const form = new URLSearchParams(init.body ?? "");
      const id = form.get("client_id") ?? "";
      if (!Object.hasOwn(clients, id) || ![clients[id]].flat().includes(form.get("client_secret") ?? "")) return ok({ error: "invalid_client" }, 401);
      const access = `tok-${issued.size + 1}`;
      issued.add(access);
      return ok({ token_type: "Bearer", expires_in: 86400, access_token: access, scope: "open-api" });
    }
    if (!token || !issued.has(token)) return ok({ message: "Unauthorized" }, 401);
    if (u.pathname === "/v1/listings") return ok(fixture("listings.json"));
    const cal = /^\/v1\/availability-pricing\/api\/calendar\/listings\/([^/]+)$/.exec(u.pathname);
    if (cal) {
      if (cal[1] !== UNIT) return ok({ message: "Listing not found", code: "LISTING_NOT_FOUND" }, 404);
      const out = [];
      for (let n = Date.parse(`${u.searchParams.get("startDate")}T00:00:00Z`); n <= Date.parse(`${u.searchParams.get("endDate")}T00:00:00Z`); n += DAY_MS) {
        const d = days(new Date(n).toISOString().slice(0, 10));
        if (d) out.push(d);
      }
      return ok({ status: 200, data: { days: out } });
    }
    if (u.pathname === "/v1/quotes") {
      const asked = call.body as { checkInDateLocalized: string; checkOutDateLocalized: string };
      return ok(quoteFor(asked.checkInDateLocalized, asked.checkOutDateLocalized), 201);
    }
    if (u.pathname === "/v1/reservations-v3/quote") {
      const id = `65f0c0de${(reservations.size + 1).toString(16).padStart(16, "0")}`;
      const status = (call.body as { status: string }).status;
      reservations.set(id, status);
      return ok({ reservationId: id, confirmationCode: "GY-TEST01", status });
    }
    const st = /^\/v1\/reservations-v3\/([^/]+)\/status$/.exec(u.pathname);
    if (st) {
      reservations.set(st[1], (call.body as { status: string }).status);
      return ok({ ok: true });
    }
    if (u.pathname === "/v1/reservations-v3") {
      const id = u.searchParams.get("reservationIds[]")!;
      return ok({ reservations: reservations.has(id) ? [{ _id: id, status: reservations.get(id), confirmationCode: "GY-TEST01" }] : [] });
    }
    if (u.pathname === "/v1/payments/record") return ok({ _id: "pay1", status: "SUCCEEDED" }, 201);
    return ok({ message: "not in fake" }, 404);
  };
  /** The calls whose path contains `part`. */
  const to = (part: string) => calls.filter((c) => c.path.includes(part));
  return { fetch, calls, to, reservations, tokenCount: () => issued.size };
}

/** One deployment's two secrets. Instances given the same ones are one deployment, as several machines would be. */
export const secrets = (): Env => ({
  ADAPTER_SIGNING_KEY: generateKeyPairSync("ed25519").privateKey.export({ format: "der", type: "pkcs8" }).toString("base64"),
  CONNECTION_SECRET_KEY: randomBytes(32).toString("base64"),
});

/**
 * A store that also shows what it holds, so a test can say what the adapter kept. It counts as one that survives a
 * restart, which this adapter asks for anywhere but on localhost.
 */
export function watchedStore(now: () => number, durable = true) {
  const kept = new Map<string, string>();
  const inner = new MemoryKv(now);
  const store: Kv = {
    durable,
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
  const keys = () => [...kept.keys()].map((k) => k.replace(/^guesty:/, "")).filter((k) => !k.startsWith("jti:"));
  /** What kinds of things are kept: the part of each key before its colon, in order. */
  const kinds = () => keys().map((k) => k.replace(/:.*/, "")).sort();
  /** The keys the store still answers for now: what is left once lifetimes have run out. */
  const live = async () => {
    const left: string[] = [];
    for (const k of kept.keys()) if ((await inner.get(k)) !== null) left.push(k.replace(/^guesty:/, ""));
    return left.filter((k) => !k.startsWith("jti:"));
  };
  return { store, kept, text, keys, kinds, live };
}

/**
 * One instance of the adapter. `env` given the same secrets() makes instances of one deployment; `share` gives them
 * one store and one clock, as machines behind one address have.
 */
export function makeApp(guesty = fakeGuesty(), env: Env = {}, deadlines?: { read: number; write: number }, share: { store?: Kv; now?: () => number; sleep?: (ms: number) => Promise<void> } = {}) {
  let now = NOW;
  const clock = share.now ?? (() => now);
  const watched = watchedStore(clock);
  const store = share.store ?? watched.store;
  const { handle, cfg, kit, notes } = createGuesty(
    { ADAPTER_BASE_URL: BASE, ...secrets(), ...env },
    { store, fetch: guesty.fetch as never, now: clock, ...(deadlines ? { deadlines } : {}), ...(share.sleep ? { sleep: share.sleep } : {}) },
  );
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
  /** A connection made with the stand-in's client id and secret. */
  const connect = async (fields: Record<string, string> = {}) => {
    const r = await call("POST", "/v1/connect", { fields: { ...CLIENT, ...fields } });
    if (r.status !== 200) throw new Error(`connect answered ${r.status}: ${JSON.stringify(r.json)}`);
    return r.json.connection_token as string;
  };
  /** A browser GET: status, where it is sent and the page's text. `path` may be a whole address on this adapter. */
  const browse = async (path: string) => {
    const res = await handle(new Request(`http://localhost${prefix}${path.startsWith(base) ? path.slice(base.length) : path}`));
    return { status: res.status, location: res.headers.get("location"), text: await res.text() };
  };
  return {
    cfg,
    kit,
    notes,
    store,
    watched,
    handle,
    call,
    connect,
    browse,
    guesty,
    clock,
    /** Moves this app's own clock. An app made with `share.now` follows the clock it was given. */
    advance: (ms: number) => (now += ms),
  };
}

export const auth = (token: string) => ({ authorization: `Bearer ${token}` });

/** What `fn` wrote to the error log, with its result. The log is put back afterwards. */
export async function logged<T>(fn: () => Promise<T>): Promise<{ result: T; lines: string[] }> {
  const lines: string[] = [];
  const original = console.error;
  console.error = (...args: unknown[]) => void lines.push(args.map(String).join(" "));
  try {
    return { result: await fn(), lines };
  } finally {
    console.error = original;
  }
}

/** A door a test holds shut: whoever waits at it goes on when it is opened. `reached` tells that somebody waits. */
export function gate() {
  let open!: () => void;
  let arrive!: () => void;
  const opened = new Promise<void>((r) => (open = r));
  const reached = new Promise<void>((r) => (arrive = r));
  return { wait: () => (arrive(), opened), open, reached };
}

/** `store`, with `tap` called before each operation: a test counts calls with it, or makes one fail by throwing. */
export const tapped = (store: Kv, tap: (op: "get" | "set" | "add" | "delete", key: string) => void): Kv => ({
  durable: store.durable,
  kind: store.kind,
  get: async (k) => (tap("get", k), store.get(k)),
  set: async (k, v, ttl) => (tap("set", k), store.set(k, v, ttl)),
  add: async (k, v, ttl) => (tap("add", k), store.add(k, v, ttl)),
  delete: async (k) => (tap("delete", k), store.delete(k)),
});

/** A store that fails every read and write, in words that must reach nobody. */
export const brokenStore = (words: string): Kv => {
  const fail = async () => Promise.reject(new Error(words));
  return { durable: true, kind: "broken", get: fail, set: fail, add: fail, delete: async () => undefined };
};
/** The payload of a compact JWS, unchecked. */
export const payloadOf = (jws: string) => JSON.parse(Buffer.from(jws.split(".")[1], "base64url").toString());

/**
 * True when `text` shows `word`: as it is, in hex, or in base64 (either alphabet) wherever in a longer value the word
 * may start. For words of five characters or more: a shorter one could be there by chance.
 */
export function shows(text: string, word: string): boolean {
  const forms = [word, Buffer.from(word).toString("hex")];
  for (let before = 0; before < 3; before++) {
    // The characters that depend on the word alone, whatever bytes come before and after it.
    const all = Buffer.from("\0".repeat(before) + word).toString("base64");
    const own = all.slice(Math.ceil((before * 8) / 6), Math.floor(((before + Buffer.byteLength(word)) * 8) / 6));
    forms.push(own, own.replaceAll("+", "-").replaceAll("/", "_"));
  }
  return forms.some((f) => f.length >= 5 && text.includes(f));
}
