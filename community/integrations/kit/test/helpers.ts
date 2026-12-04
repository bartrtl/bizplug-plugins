import { generateKeyPairSync, randomBytes } from "node:crypto";
import { harbourAdapter } from "../example/adapter.ts";
import type { Harbour } from "../example/harbour.ts";
import { createCaller, loadKitConfig, MemoryKv, type Env, type Kit, type KitConfig, type Kv } from "../src/index.ts";

export const NOW = Date.parse("2027-03-01T12:00:00Z");
export const BASE = "https://adapter.example";

/** The key that plays BizPlug's in these tests, and a stranger's. */
export const bizplugKey = generateKeyPairSync("ed25519").privateKey;
export const strangerKey = generateKeyPairSync("ed25519").privateKey;
export const newSigningKey = () => generateKeyPairSync("ed25519").privateKey.export({ format: "der", type: "pkcs8" }).toString("base64");
export const newSecret = () => randomBytes(32).toString("base64");

/** One deployment's secrets: several instances of an adapter share them, as several machines would. */
export function secrets(): Env {
  return { ADAPTER_SIGNING_KEY: newSigningKey(), CONNECTION_SECRET_KEY: newSecret() };
}

export function env(over: Env = {}, base = BASE): Env {
  const bizplug = createCaller({ baseUrl: base, listing: "x", key: bizplugKey, kid: "bizplug-test" });
  return { ADAPTER_BASE_URL: base, ...secrets(), BIZPLUG_KEYS_JSON: JSON.stringify(bizplug.jwks), ...over };
}

export const config = (over: Env = {}, id = "kit-test"): KitConfig => loadKitConfig(env(over), { id, tokenPrefix: "tst" });

/** A clock tests move by hand. */
export function clock(start = NOW) {
  let t = start;
  return { now: () => t, advance: (ms: number) => (t += ms), set: (ms: number) => (t = ms) };
}

/** The example adapter, as one instance of a deployment. `over` is its environment; instances given the same secrets are one deployment. */
export function instance(over: Env = {}, opts: { store?: Kv; id?: string; harbour?: Harbour; time?: ReturnType<typeof clock> } = {}) {
  const time = opts.time ?? clock();
  const memory = new MemoryKv(time.now);
  const store = opts.store ?? memory;
  let kit!: Kit<{ key: string; bookingUrl?: string }>;
  let harbour!: Harbour;
  const e = env(over, over.ADAPTER_BASE_URL ?? BASE);
  const made = harbourAdapter({ id: opts.id, harbour: opts.harbour, made: (k, h) => ((kit = k), (harbour = h)) }).create(e, { store, now: time.now });
  const bizplug = createCaller({ baseUrl: made.cfg.baseUrl.toString().replace(/\/$/, ""), listing: made.cfg.listingId, key: bizplugKey, kid: "bizplug-test", handle: made.handle, now: time.now });
  const connect = async (fields: Record<string, string> = {}) => {
    const r = await bizplug.call("POST", "/v1/connect", { body: { fields: { key: "demo-key", ...fields } } });
    if (r.status !== 200) throw new Error(`connect answered ${r.status}: ${r.text}`);
    return r.json.connection_token as string;
  };
  return { ...made, env: e, kit, harbour, store, memory, time, bizplug, connect };
}

export const STAY = { unit: "villa", check_in: "2027-04-12", check_out: "2027-04-15", adults: 2, children: 1 };
