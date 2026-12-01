import { createHash, generateKeyPairSync, randomBytes, randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { createApp } from "../src/app.ts";
import { loadConfig } from "../src/config.ts";
import { publicJwk, signJws } from "../src/jws.ts";
import { MemoryStore } from "../src/store.ts";

export const NOW = Date.parse("2027-03-01T12:00:00Z");
export const BASE = "https://guesty.adapter.example";
export const UNIT = "66afac773445df0013074d3b";
export const fixture = (name: string) => JSON.parse(readFileSync(new URL(`./fixtures/${name}`, import.meta.url), "utf8"));

/** BizPlug's own key pair, as the adapter would fetch it from bizplug-keys.json. */
const bizplug = generateKeyPairSync("ed25519").privateKey;
const bizplugJwk = publicJwk(bizplug, "bizplug-test");

export function bizplugSignature(method: string, path: string, body = "", over: Record<string, unknown> = {}, at = NOW) {
  const iat = Math.floor(at / 1000);
  return signJws(
    { iss: "https://www.bizplug.ai", aud: BASE, htm: method, htu: `${BASE}${path}`, body_sha256: createHash("sha256").update(body).digest("base64url"), iat, exp: iat + 60, jti: randomUUID(), listing: "guesty", ...over },
    bizplug,
    "bizplug-test",
  );
}

export type Call = { method: string; url: string; body?: unknown };

/** A Guesty that answers from fixtures; `days` decides each date's calendar entry. */
export function fakeGuesty(opts: { days?: (date: string) => Record<string, unknown> | null; tokenStatus?: number; on?: (c: Call) => Response | undefined } = {}) {
  const calls: Call[] = [];
  let tokens = 0;
  const reservations = new Map<string, string>();
  const days = opts.days ?? ((date: string) => ({ date, price: 120, currency: "USD", minNights: 2, status: "available", cta: false, ctd: false }));
  const fetch = async (url: string, init: { method: string; body?: string }) => {
    const call: Call = { method: init.method, url, body: init.body && init.method !== "GET" ? (url.includes("oauth2") ? init.body : JSON.parse(init.body)) : undefined };
    calls.push(call);
    const custom = opts.on?.(call);
    if (custom) return custom;
    const u = new URL(url);
    const ok = (b: unknown, status = 200) => new Response(JSON.stringify(b), { status, headers: { "content-type": "application/json" } });
    if (u.href === "https://www.bizplug.ai/.well-known/bizplug-keys.json") return ok({ keys: [bizplugJwk] });
    if (u.pathname === "/oauth2/token") {
      if (opts.tokenStatus) return ok({ error: "invalid_client" }, opts.tokenStatus);
      tokens++;
      return ok({ token_type: "Bearer", expires_in: 86400, access_token: `tok-${tokens}`, scope: "open-api" });
    }
    if (u.pathname === "/v1/listings") return ok(fixture("listings.json"));
    const cal = /^\/v1\/availability-pricing\/api\/calendar\/listings\/([^/]+)$/.exec(u.pathname);
    if (cal) {
      if (cal[1] !== UNIT) return ok({ message: "Listing not found", code: "LISTING_NOT_FOUND" }, 404);
      const out = [];
      for (let n = Date.parse(`${u.searchParams.get("startDate")}T00:00:00Z`); n <= Date.parse(`${u.searchParams.get("endDate")}T00:00:00Z`); n += 86400000) {
        const d = days(new Date(n).toISOString().slice(0, 10));
        if (d) out.push(d);
      }
      return ok({ status: 200, data: { days: out } });
    }
    if (u.pathname === "/v1/quotes") return ok(fixture("quote.json"), 201);
    if (u.pathname === "/v1/reservations-v3/quote") {
      const id = randomBytes(12).toString("hex");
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
  return { fetch, calls, reservations, tokenCount: () => tokens };
}

export function makeApp(guesty = fakeGuesty(), env: Record<string, string> = {}) {
  const key = generateKeyPairSync("ed25519").privateKey.export({ format: "pem", type: "pkcs8" }).toString();
  const cfg = loadConfig({ ADAPTER_BASE_URL: BASE, ADAPTER_SIGNING_KEY: key, CONNECTION_SECRET_KEY: randomBytes(32).toString("base64"), ...env });
  let now = NOW;
  const clock = () => now;
  const store = new MemoryStore(clock);
  const handle = createApp({ cfg, store, fetch: guesty.fetch as never, now: clock });
  const call = async (method: string, path: string, body?: unknown, headers: Record<string, string> = {}) => {
    const text = body === undefined ? "" : JSON.stringify(body);
    const signed = path.startsWith("/v1/connect") || path.startsWith("/v1/book");
    const res = await handle(
      new Request(`http://localhost${path}`, {
        method,
        headers: { "content-type": "application/json", ...(signed ? { "bizplug-signature": bizplugSignature(method, path, text, {}, now) } : {}), ...headers },
        body: text || undefined,
      }),
    );
    return { status: res.status, headers: res.headers, json: res.headers.get("content-type")?.includes("json") ? await res.json() : null };
  };
  const connect = async (fields: Record<string, string> = {}) => {
    const r = await call("POST", "/v1/connect", { fields: { client_id: "cid", client_secret: "csecret", ...fields } });
    return r.json.connection_token as string;
  };
  /** A second instance of the adapter on the same store (another server behind the same address). */
  const twin = () => createApp({ cfg, store, fetch: guesty.fetch as never, now: clock });
  return { cfg, store, handle, call, connect, guesty, twin, clock, advance: (ms: number) => (now += ms) };
}

export const auth = (token: string) => ({ authorization: `Bearer ${token}` });
