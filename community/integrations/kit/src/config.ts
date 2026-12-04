/** What every adapter reads from its environment, read once at start. An adapter adds its own to this (its API's address). */
import type { KeyObject } from "node:crypto";
import { loadPrivateKey, publicJwk, type Jwk, type Jwks } from "./jws.ts";

export const BIZPLUG_KEYS_URL = "https://www.bizplug.ai/.well-known/bizplug-keys.json";
export const BIZPLUG_ISSUER = "https://www.bizplug.ai";

export type Env = Record<string, string | undefined>;

export type KitConfig = {
  /** For the log: "bizplug-lodgify". Never a secret. */
  name: string;
  /** The listing's base_url: where BizPlug calls this adapter. Also the htu prefix of BizPlug's signatures. */
  baseUrl: URL;
  /** The base URL is on localhost: a developer's machine. */
  local: boolean;
  /** The listing's id: the offers' node_id, and what separates this adapter's keys and stored entries from another's. */
  listingId: string;
  /** What this adapter's connection tokens start with: "ldg" gives "ldg_...". */
  tokenPrefix: string;
  signingKey: KeyObject;
  publicKey: Jwk;
  /** The master keys, 32 bytes each: the first seals, all open (vault.ts). */
  secretKeys: Buffer[];
  /** Where BizPlug's key set is read from. */
  bizplugKeysUrl: string;
  /** A key set given in the environment instead (BIZPLUG_KEYS_JSON): then nothing is fetched. */
  bizplugKeys: Jwks | null;
  bizplugIssuer: string;
  /** Accept `BizPlug-Signature: test` (for `bizplug integration test`). Never on a server unless forced. */
  testMode: boolean;
  /**
   * BizPlug's signature is required on every call, not only on /v1/connect* and /v1/book* where stay/1 demands it.
   * On unless REQUIRE_SIGNED_READS=off: a connection token alone then opens nothing, whoever holds it.
   */
  requireSignedReads: boolean;
};

/** Who the adapter is, as its own code states it; LISTING_ID in the environment renames it. */
export type AdapterIdentity = { id: string; tokenPrefix: string };

const LOCAL = ["localhost", "127.0.0.1", "[::1]"];
export const isLocalHost = (hostname: string) => LOCAL.includes(hostname);

const flag = (env: Env, name: string): boolean | undefined => {
  const v = env[name]?.trim().toLowerCase();
  if (!v) return undefined;
  if (["on", "true", "1", "yes"].includes(v)) return true;
  if (["off", "false", "0", "no"].includes(v)) return false;
  // A typo must not quietly switch a check off.
  throw new Error(`${name} must be on or off`);
};

/** An https address, or http on localhost when the adapter itself runs there. Throws with the variable's name. */
export function serviceUrl(value: string, name: string, adapterIsLocal: boolean): string {
  let u: URL;
  try {
    u = new URL(value);
  } catch {
    throw new Error(`${name} is not an address`);
  }
  if (u.username || u.password) throw new Error(`${name} must not carry a user name or password`);
  if (u.protocol !== "https:" && !(u.protocol === "http:" && isLocalHost(u.hostname) && adapterIsLocal)) throw new Error(`${name} must be https`);
  return value.replace(/\/+$/, "");
}

export function loadKitConfig(env: Env, who: AdapterIdentity): KitConfig {
  const need = (k: string) => {
    const v = env[k]?.trim();
    if (!v) throw new Error(`${k} is not set (README: Deploy). To try the adapter on your own machine with nothing to set: npm run dev`);
    return v;
  };
  const address = need("ADAPTER_BASE_URL").replace(/\/+$/, "");
  let baseUrl: URL;
  try {
    baseUrl = new URL(address);
  } catch {
    throw new Error("ADAPTER_BASE_URL is not an address");
  }
  const local = isLocalHost(baseUrl.hostname);
  if (baseUrl.protocol !== "https:" && !(baseUrl.protocol === "http:" && local)) throw new Error("ADAPTER_BASE_URL must be https");
  if (baseUrl.username || baseUrl.password || baseUrl.search || baseUrl.hash) throw new Error("ADAPTER_BASE_URL must be an address with nothing after its path");

  const signingKey = loadPrivateKey(need("ADAPTER_SIGNING_KEY"));
  const secretKeys = [need("CONNECTION_SECRET_KEY"), ...(env.CONNECTION_SECRET_KEY_PREVIOUS ?? "").split(/[\s,]+/).filter(Boolean)].map((text, i) => {
    const key = Buffer.from(text, "base64");
    if (key.length !== 32) throw new Error(`${i ? "CONNECTION_SECRET_KEY_PREVIOUS" : "CONNECTION_SECRET_KEY"} must be 32 bytes, base64`);
    return key;
  });

  const testMode = flag(env, "ADAPTER_TEST_MODE") === true;
  // Test signatures are for a developer's machine. Anywhere else they must be forced on, whatever NODE_ENV says.
  if (testMode && (!local || env.NODE_ENV === "production") && flag(env, "ADAPTER_TEST_MODE_FORCE") !== true)
    throw new Error("ADAPTER_TEST_MODE=on is refused unless ADAPTER_BASE_URL is on localhost and NODE_ENV is not production (set ADAPTER_TEST_MODE_FORCE=on to override)");

  let bizplugKeys: Jwks | null = null;
  if (env.BIZPLUG_KEYS_JSON?.trim()) {
    try {
      bizplugKeys = JSON.parse(env.BIZPLUG_KEYS_JSON) as Jwks;
    } catch {
      bizplugKeys = null;
    }
    if (!bizplugKeys || !Array.isArray(bizplugKeys.keys) || !bizplugKeys.keys.length) throw new Error('BIZPLUG_KEYS_JSON must be a key set: {"keys":[...]}');
  }
  const id = env.LISTING_ID?.trim() || who.id;
  if (!/^[a-z0-9][a-z0-9-]{1,38}[a-z0-9]$/.test(id)) throw new Error("LISTING_ID must be a listing id: 3 to 40 lower-case letters, digits and hyphens");
  return {
    name: `bizplug-${id}`,
    baseUrl,
    local,
    listingId: id,
    tokenPrefix: who.tokenPrefix,
    signingKey,
    publicKey: publicJwk(signingKey, env.ADAPTER_KEY_ID?.trim() || undefined),
    secretKeys,
    bizplugKeysUrl: serviceUrl(env.BIZPLUG_KEYS_URL?.trim() || BIZPLUG_KEYS_URL, "BIZPLUG_KEYS_URL", local),
    bizplugKeys,
    bizplugIssuer: (env.BIZPLUG_ISSUER?.trim() || BIZPLUG_ISSUER).replace(/\/+$/, ""),
    testMode,
    requireSignedReads: flag(env, "REQUIRE_SIGNED_READS") ?? true,
  };
}
