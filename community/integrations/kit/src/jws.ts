/**
 * Compact JWS with EdDSA (Ed25519), as VRP offers and BizPlug's request signatures use. node:crypto only.
 */
import { createHash, createPrivateKey, createPublicKey, sign, verify, type KeyObject } from "node:crypto";
import { b64u, fromB64u } from "./b64.ts";

export type Jwk = { kty: string; crv: string; x: string; kid?: string; use?: string; alg?: string; key_ops?: string[] };
export type Jwks = { keys: Jwk[] };

/** A private key from the environment: PKCS8 as base64 (what `bin/keys.ts` prints) or as PEM, or an Ed25519 private JWK as JSON. */
export function loadPrivateKey(text: string, name = "ADAPTER_SIGNING_KEY"): KeyObject {
  const t = text.trim().replace(/\\n/g, "\n");
  let key: KeyObject;
  try {
    if (t.includes("BEGIN")) key = createPrivateKey(t);
    else if (t.startsWith("{")) key = createPrivateKey({ key: JSON.parse(t), format: "jwk" });
    else key = createPrivateKey({ key: Buffer.from(t, "base64"), format: "der", type: "pkcs8" });
  } catch {
    // Never the key's text in the message.
    throw new Error(`${name} is not a PKCS8 key (base64 or PEM) or a private JWK`);
  }
  if (key.asymmetricKeyType !== "ed25519") throw new Error(`${name} must be an Ed25519 private key`);
  return key;
}

/** RFC 7638 thumbprint of an OKP key, used as the default kid. */
export const thumbprint = (jwk: Pick<Jwk, "crv" | "kty" | "x">) =>
  b64u(createHash("sha256").update(JSON.stringify({ crv: jwk.crv, kty: jwk.kty, x: jwk.x })).digest());

export function publicJwk(key: KeyObject, kid?: string): Jwk {
  const j = createPublicKey(key).export({ format: "jwk" }) as { kty: string; crv: string; x: string };
  return { kty: j.kty, crv: j.crv, x: j.x, kid: kid || thumbprint(j), use: "sig", alg: "EdDSA", key_ops: ["verify"] };
}

export function signJws(payload: unknown, key: KeyObject, kid: string, typ?: string): string {
  const head = b64u(JSON.stringify({ alg: "EdDSA", kid, ...(typ ? { typ } : {}) }));
  const body = b64u(JSON.stringify(payload));
  return `${head}.${body}.${b64u(sign(null, Buffer.from(`${head}.${body}`), key))}`;
}

/** Public keys already parsed, by their `x`: a signature check then costs the check alone. */
const parsed = new Map<string, KeyObject>();
function publicKeyOf(x: string): KeyObject {
  let key = parsed.get(x);
  if (!key) {
    key = createPublicKey({ key: { kty: "OKP", crv: "Ed25519", x }, format: "jwk" });
    if (parsed.size >= 64) parsed.delete(parsed.keys().next().value!);
    parsed.set(x, key);
  }
  return key;
}

export type JwsResult = { ok: true; payload: Record<string, unknown>; kid: string; typ?: string } | { ok: false; reason: string; kid?: string };

export function verifyJws(jws: unknown, jwks: Jwks): JwsResult {
  const parts = typeof jws === "string" && jws.length <= 16_384 ? jws.split(".") : [];
  if (parts.length !== 3) return { ok: false, reason: "malformed_jws" };
  let header: { alg?: string; kid?: string; typ?: unknown };
  let payload: Record<string, unknown>;
  try {
    header = JSON.parse(fromB64u(parts[0]).toString("utf8"));
    payload = JSON.parse(fromB64u(parts[1]).toString("utf8"));
  } catch {
    return { ok: false, reason: "malformed_jws" };
  }
  if (!header || typeof header !== "object") return { ok: false, reason: "malformed_jws" };
  if (header.alg !== "EdDSA") return { ok: false, reason: "unsupported_alg" };
  if (typeof header.kid !== "string") return { ok: false, reason: "kid_missing" };
  const jwk = jwks.keys.find((k) => k && k.kid === header.kid && k.kty === "OKP" && k.crv === "Ed25519");
  if (!jwk) return { ok: false, reason: "unknown_kid", kid: header.kid };
  let ok = false;
  try {
    ok = verify(null, Buffer.from(`${parts[0]}.${parts[1]}`), publicKeyOf(jwk.x), fromB64u(parts[2]));
  } catch {
    ok = false;
  }
  if (!ok) return { ok: false, reason: "bad_signature", kid: header.kid };
  if (!payload || typeof payload !== "object" || Array.isArray(payload)) return { ok: false, reason: "malformed_payload" };
  return { ok: true, payload, kid: header.kid, ...(typeof header.typ === "string" ? { typ: header.typ } : {}) };
}
