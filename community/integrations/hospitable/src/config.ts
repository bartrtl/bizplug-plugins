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
  /** Hospitable's Public API, with its version: https://public.api.hospitable.com/v2. */
  hospitableApi: string;
  /**
   * Set when this adapter is an approved Hospitable vendor: businesses then connect by signing in to Hospitable
   * (listing `connect.kind: "redirect"`). Unset, they connect with a Personal Access Token (`connect.kind: "fields"`).
   */
  oauth: { clientId: string; clientSecret: string; authorizeUrl: string; tokenUrl: string } | null;
  /** Hosts /go/<offer id> may forward a guest to: where Hospitable's booking flow lives. */
  bookingHosts: string[];
};

const HOST = /^(?=.{1,253}$)(?:(?!-)[a-z0-9-]{1,63}(?<!-)\.)+[a-z]{2,63}$/;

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
  const clientId = env.HOSPITABLE_CLIENT_ID?.trim();
  const clientSecret = env.HOSPITABLE_CLIENT_SECRET?.trim();
  if (!clientId !== !clientSecret) throw new Error("Set both HOSPITABLE_CLIENT_ID and HOSPITABLE_CLIENT_SECRET, or neither");
  const authBase = (env.HOSPITABLE_AUTH_BASE || "https://auth.hospitable.com").replace(/\/+$/, "");
  const bookingHosts = (env.HOSPITABLE_BOOKING_HOSTS || "booking.hospitable.com").split(/[\s,]+/).filter(Boolean).map((h) => h.toLowerCase());
  for (const h of bookingHosts) if (!HOST.test(h)) throw new Error(`HOSPITABLE_BOOKING_HOSTS: "${h}" is not a host name`);
  return {
    baseUrl,
    local,
    listingId: env.LISTING_ID || "hospitable",
    signingKey,
    publicKey: publicJwk(signingKey, env.ADAPTER_KEY_ID),
    sealKey,
    bizplugKeysUrl: env.BIZPLUG_KEYS_URL || "https://www.bizplug.ai/.well-known/bizplug-keys.json",
    bizplugIssuer: (env.BIZPLUG_ISSUER || "https://www.bizplug.ai").replace(/\/+$/, ""),
    testMode,
    requireSignedReads: env.REQUIRE_SIGNED_READS === "on",
    hospitableApi: (env.HOSPITABLE_API_BASE || "https://public.api.hospitable.com/v2").replace(/\/+$/, ""),
    oauth: clientId && clientSecret ? { clientId, clientSecret, authorizeUrl: `${authBase}/oauth/authorize`, tokenUrl: `${authBase}/oauth/token` } : null,
    bookingHosts,
  };
}
