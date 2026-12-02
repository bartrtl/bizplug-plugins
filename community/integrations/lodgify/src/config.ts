/** Everything the adapter reads from its environment, read once at start (README: Deploy). */
import type { KeyObject } from "node:crypto";
import { loadPrivateKey, publicJwk, type Jwk } from "./jws.ts";

export type Config = {
  /** The listing's base_url: where BizPlug calls this adapter. Also the htu prefix of BizPlug's signatures. */
  baseUrl: URL;
  /** The base URL is on localhost: a developer's machine. */
  local: boolean;
  /** The listing's id: the offers' node_id. */
  listingId: string;
  signingKey: KeyObject;
  publicKey: Jwk;
  /** 32 bytes, for AES-256-GCM. */
  sealKey: Buffer;
  bizplugKeysUrl: string;
  bizplugIssuer: string;
  /** Accept `BizPlug-Signature: test` (for `bizplug integration test`). Never in production unless forced. */
  testMode: boolean;
  /** Also require BizPlug's signature on the read calls (it is always required on /v1/connect* and /v1/book*). */
  requireSignedReads: boolean;
  /** Lodgify's Public API, without a version: https://api.lodgify.com. */
  lodgifyApi: string;
};

export function loadConfig(env: Record<string, string | undefined> = process.env): Config {
  const need = (k: string) => {
    const v = env[k]?.trim();
    if (!v) throw new Error(`${k} is not set (see README: Deploy)`);
    return v;
  };
  const baseUrl = new URL(need("ADAPTER_BASE_URL").replace(/\/+$/, ""));
  if (baseUrl.protocol !== "https:" && !["localhost", "127.0.0.1"].includes(baseUrl.hostname)) throw new Error("ADAPTER_BASE_URL must be https");
  const signingKey = loadPrivateKey(need("ADAPTER_SIGNING_KEY"));
  const sealKey = Buffer.from(need("CONNECTION_SECRET_KEY"), "base64");
  if (sealKey.length !== 32) throw new Error("CONNECTION_SECRET_KEY must be 32 bytes, base64");
  const local = ["localhost", "127.0.0.1"].includes(baseUrl.hostname);
  const testMode = env.ADAPTER_TEST_MODE === "on";
  // Test signatures are for a developer's machine. Anywhere else they must be forced on, whatever NODE_ENV says.
  if (testMode && (!local || env.NODE_ENV === "production") && env.ADAPTER_TEST_MODE_FORCE !== "on")
    throw new Error("ADAPTER_TEST_MODE=on is refused unless ADAPTER_BASE_URL is on localhost and NODE_ENV is not production (set ADAPTER_TEST_MODE_FORCE=on to override)");
  const lodgifyApi = (env.LODGIFY_API_BASE || "https://api.lodgify.com").replace(/\/+$/, "");
  // The API key of every business is sent there: never over plain http to another machine.
  const api = new URL(lodgifyApi);
  if (api.protocol !== "https:" && !["localhost", "127.0.0.1"].includes(api.hostname)) throw new Error("LODGIFY_API_BASE must be https");
  return {
    baseUrl,
    local,
    listingId: env.LISTING_ID || "lodgify",
    signingKey,
    publicKey: publicJwk(signingKey, env.ADAPTER_KEY_ID),
    sealKey,
    bizplugKeysUrl: env.BIZPLUG_KEYS_URL || "https://www.bizplug.ai/.well-known/bizplug-keys.json",
    bizplugIssuer: (env.BIZPLUG_ISSUER || "https://www.bizplug.ai").replace(/\/+$/, ""),
    testMode,
    requireSignedReads: env.REQUIRE_SIGNED_READS === "on",
    lodgifyApi,
  };
}
