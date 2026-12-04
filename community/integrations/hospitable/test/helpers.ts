import { createHash, generateKeyPairSync, randomBytes, randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { MemoryKv, publicJwk, signJws, type Env, type Kv } from "../../kit/src/index.ts";
import { createHospitable } from "../src/app.ts";

export const NOW = Date.parse("2027-03-01T12:00:00Z");
export const BASE = "https://hospitable.adapter.example";
export const UNIT = "0e8a6a53-9c1f-4b7e-a4a1-3f1d2c5b7a10";
export const UNLISTED = "7b1d0c2e-5a4f-4e3d-9c8b-6a5f4e3d2c1b";
export const NO_CAPACITY = "c3d4e5f6-0a1b-4c2d-8e3f-4a5b6c7d8e9f";
export const RETURN = "https://www.bizplug.ai/portal/integrations/return";
/** The Personal Access Token the stand-in for Hospitable accepts. */
export const PAT = "pat-good";
export const fixture = (name: string) => JSON.parse(readFileSync(new URL(`./fixtures/${name}`, import.meta.url), "utf8"));

/** BizPlug's own key pair, as the adapter would fetch it from bizplug-keys.json. */
const bizplug = generateKeyPairSync("ed25519").privateKey;
const bizplugJwk = publicJwk(bizplug, "bizplug-test");
const stranger = generateKeyPairSync("ed25519").privateKey;

export function bizplugSignature(method: string, path: string, body = "", over: Record<string, unknown> = {}, at = NOW, opts: { typ?: string; byStranger?: boolean; base?: string } = {}) {
  const iat = Math.floor(at / 1000);
  const base = opts.base ?? BASE;
  return signJws(
    { iss: "https://www.bizplug.ai", aud: base, htm: method, htu: `${base}${path}`, body_sha256: createHash("sha256").update(body).digest("base64url"), iat, exp: iat + 60, jti: randomUUID(), listing: "hospitable", ...over },
    opts.byStranger ? stranger : bizplug,
    "bizplug-test",
    opts.typ ?? "bizplug-request+jwt",
  );
}

/** The state BizPlug's portal signs when a business starts a redirect connection (plugin-ops.ts, partnerConnectUrl). */
export function connectState(over: Record<string, unknown> = {}, opts: { at?: number; typ?: string; byStranger?: boolean } = {}) {
  const payload = { kind: "partner-connect", listing: "hospitable", plugin: "plg_1", client: "user_1", return: RETURN, exp: Math.floor((opts.at ?? NOW) / 1000) + 15 * 60, nonce: randomUUID(), ...over };
  return signJws(payload, opts.byStranger ? stranger : bizplug, "bizplug-test", opts.typ ?? "bizplug-connect+jwt");
}

export type Call = { method: string; url: string; body?: unknown; auth?: string };
type Day = Record<string, unknown> | null;

export const day = (date: string, over: Record<string, unknown> = {}): Record<string, unknown> => ({
  date,
  day: "MONDAY",
  min_stay: 2,
  note: null,
  status: { reason: "AVAILABLE", source_type: null, source: null, available: true },
  price: { amount: 12000, formatted: "$120.00", currency: "USD" },
  closed_for_checkin: false,
  closed_for_checkout: false,
  reservation_id: null,
  reservation_code: null,
  ...over,
});
export const taken = { status: { reason: "RESERVED", source_type: "RESERVATION", source: "Airbnb", available: false } };

/** A Hospitable that answers from fixtures. `days` decides each date's calendar entry; `on` can answer any call itself. */
export function fakeHospitable(
  opts: {
    days?: (date: string) => Day;
    properties?: unknown[];
    quote?: unknown;
    quoteStatus?: number;
    validTokens?: string[];
    singleUseRefresh?: boolean;
    on?: (c: Call) => Response | undefined | Promise<Response | undefined>;
  } = {},
) {
  const calls: Call[] = [];
  const valid = new Set(opts.validTokens ?? [PAT, "acc-1"]);
  const refresh = new Set(["ref-1"]);
  let issued = 1;
  const days = opts.days ?? ((date: string) => day(date));
  const ok = (b: unknown, status = 200) => new Response(JSON.stringify(b), { status, headers: { "content-type": "application/json" } });
  const fetch = async (url: string, init: { method: string; body?: string; headers?: Record<string, string> }) => {
    const call: Call = { method: init.method, url, body: init.body ? JSON.parse(init.body) : undefined, auth: init.headers?.authorization };
    calls.push(call);
    const custom = await opts.on?.(call);
    if (custom) return custom;
    const u = new URL(url);
    if (u.href === "https://www.bizplug.ai/.well-known/bizplug-keys.json") return ok({ keys: [bizplugJwk] });
    if (u.href === "https://auth.hospitable.com/oauth/token") {
      const b = call.body as Record<string, string>;
      if (b.client_id !== "vendor-id" || b.client_secret !== "vendor-secret") return ok({ error: "invalid_client" }, 401);
      if (b.grant_type === "authorization_code" ? b.code !== "hosp-code" : !refresh.has(b.refresh_token)) return ok({ error: "invalid_grant" }, 400);
      if (opts.singleUseRefresh && b.grant_type === "refresh_token") refresh.delete(b.refresh_token);
      issued++;
      valid.add(`acc-${issued}`);
      refresh.add(`ref-${issued}`);
      return ok({ token_type: "Bearer", expires_in: 43200, access_token: `acc-${issued}`, refresh_token: `ref-${issued}` });
    }
    if (u.origin !== "https://public.api.hospitable.com" || !u.pathname.startsWith("/v2/")) return ok({ message: "not in fake" }, 404);
    if (!valid.has((call.auth ?? "").replace(/^Bearer /, ""))) return ok({ message: "Unauthenticated." }, 401);
    const path = u.pathname.slice(3);
    if (path === "/properties") {
      const all = opts.properties ?? fixture("properties.json").data;
      const per = Number(u.searchParams.get("per_page"));
      const page = Number(u.searchParams.get("page"));
      const last = Math.max(1, Math.ceil(all.length / per));
      return ok({ data: all.slice((page - 1) * per, page * per), meta: { current_page: page, last_page: last, per_page: per, total: all.length } });
    }
    const cal = /^\/properties\/([^/]+)\/calendar$/.exec(path);
    if (cal) {
      const from = u.searchParams.get("start_date")!;
      const to = u.searchParams.get("end_date")!;
      const out = [];
      for (let n = Date.parse(`${from}T00:00:00Z`); n <= Date.parse(`${to}T00:00:00Z`); n += 86400000) {
        const d = days(new Date(n).toISOString().slice(0, 10));
        if (d) out.push(d);
      }
      return ok({ data: { start_date: from, end_date: to, days: out } });
    }
    if (/^\/properties\/[^/]+\/quote$/.test(path) && init.method === "POST") {
      if (opts.quoteStatus) return ok({ status_code: opts.quoteStatus, reason_phrase: "Refused." }, opts.quoteStatus);
      return ok(opts.quote ?? fixture("quote.json"));
    }
    return ok({ status_code: 404, reason_phrase: "Not found." }, 404);
  };
  const to = (part: string) => calls.filter((c) => c.url.includes(part));
  return { fetch, calls, to, revoke: (t: string) => valid.delete(t), dropRefresh: (t: string) => refresh.delete(t), tokenCalls: () => to("/oauth/token").length };
}

export const OAUTH_ENV = { HOSPITABLE_CLIENT_ID: "vendor-id", HOSPITABLE_CLIENT_SECRET: "vendor-secret" };

/** One deployment's two secrets. Instances given the same ones are one deployment, as several machines would be. */
export const secrets = (): Env => ({
  ADAPTER_SIGNING_KEY: generateKeyPairSync("ed25519").privateKey.export({ format: "der", type: "pkcs8" }).toString("base64"),
  CONNECTION_SECRET_KEY: randomBytes(32).toString("base64"),
});

/**
 * A store that also shows what it holds, so a test can say what the adapter kept. It stands in for one that keeps
 * what is written (a file, Redis, MongoDB) unless `durable` is false: then it is the memory an adapter has with no
 * STORE_URL.
 */
export function watchedStore(now: () => number, durable = true) {
  const kept = new Map<string, string>();
  const inner = new MemoryKv(now);
  const store: Kv = {
    durable,
    kind: durable ? "test" : "memory",
    get: (k) => inner.get(k),
    set: (k, v, ttl) => (kept.set(k, v), inner.set(k, v, ttl)),
    add: async (k, v, ttl) => {
      const added = await inner.add(k, v, ttl);
      if (added) kept.set(k, v);
      return added;
    },
    delete: (k) => (kept.delete(k), inner.delete(k)),
  };
  /** Without the adapter's own prefix, and without the used request signatures. */
  const own = (keys: Iterable<string>) => [...keys].map((k) => k.replace(/^hospitable:/, "")).filter((k) => !k.startsWith("jti:"));
  /** Every key and value ever written and not deleted, as one text. */
  const text = () => JSON.stringify([...kept]);
  /** The keys written and not deleted, whether their time is up or not. */
  const keys = () => own(kept.keys());
  /** The keys the store still answers for now: what is left once lifetimes have run out. */
  const live = async () => {
    const left: string[] = [];
    for (const k of kept.keys()) if ((await inner.get(k)) !== null) left.push(k);
    return own(left);
  };
  return { store, kept, text, keys, live };
}

export function makeApp(hospitable = fakeHospitable(), env: Env = {}, deadlines?: { read: number; write: number }, share: { store?: Kv; now?: () => number; sleep?: (ms: number) => Promise<void> } = {}) {
  let now = NOW;
  const clock = share.now ?? (() => now);
  const watched = watchedStore(clock);
  const store = share.store ?? watched.store;
  const { handle, cfg, kit } = createHospitable(
    { ADAPTER_BASE_URL: BASE, ...secrets(), ...env },
    { store, fetch: hospitable.fetch as never, now: clock, ...(deadlines ? { deadlines } : {}), ...(share.sleep ? { sleep: share.sleep } : {}) },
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
  /** A connection made with a Personal Access Token. */
  const connect = async (fields: Record<string, string> = {}) => {
    const r = await call("POST", "/v1/connect", { fields: { access_token: PAT, ...fields } });
    if (r.status !== 200) throw new Error(`connect answered ${r.status}: ${JSON.stringify(r.json)}`);
    return r.json.connection_token as string;
  };
  /** A browser GET: status, where it is sent, the page's text and the cookie it was given. `path` may be a whole address on this adapter. */
  const browse = async (path: string, cookie = "") => {
    const res = await handle(new Request(`http://localhost${prefix}${path.startsWith(base) ? path.slice(base.length) : path}`, { headers: cookie ? { cookie } : {} }));
    return { status: res.status, location: res.headers.get("location"), text: await res.text(), cookie: (res.headers.get("set-cookie") ?? "").split(";")[0] };
  };
  /** A sign-in up to the one-time code, as BizPlug's portal and a business's browser would do it. */
  const signIn = async () => {
    const state = connectState({}, { at: clock() });
    const start = await browse(`/connect?state=${encodeURIComponent(state)}&return_url=${encodeURIComponent(RETURN)}`);
    const attempt = new URL(start.location!).searchParams.get("state")!;
    const back = await browse(`/oauth/callback?code=hosp-code&state=${attempt}`, start.cookie);
    const code = new URL(back.location!).searchParams.get("code")!;
    return { state, code, start, back, attempt };
  };
  /** A whole redirect connection: the sign-in, then BizPlug exchanging the code for the connection token. */
  const connectOAuth = async () => {
    const s = await signIn();
    const r = await call("POST", "/v1/connect/token", { code: s.code, state: s.state });
    return { token: r.json?.connection_token as string, response: r, ...s };
  };
  return {
    cfg,
    kit,
    store,
    watched,
    handle,
    call,
    connect,
    signIn,
    connectOAuth,
    browse,
    hospitable,
    clock,
    /** Moves this app's own clock. An app made with `share.now` follows the clock it was given. */
    advance: (ms: number) => (now += ms),
  };
}

export const auth = (token: string) => ({ authorization: `Bearer ${token}` });
/** The payload of a compact JWS, unchecked. */
export const payloadOf = (jws: string) => JSON.parse(Buffer.from(jws.split(".")[1], "base64url").toString());
