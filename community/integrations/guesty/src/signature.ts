/**
 * BizPlug's request signature (stay/1 §2.2): `BizPlug-Signature` is a compact JWS (EdDSA) by a key in BizPlug's key
 * set, over { iss, aud, htm, htu, body_sha256, iat, exp, jti, listing }. Checked here: signature, iss, aud (this
 * adapter's base_url), method, full URL, body hash, expiry, and the jti not seen in the last 2 minutes.
 */
import { createHash } from "node:crypto";
import { AdapterError } from "./errors.ts";
import { verifyJws, type Jwks } from "./jws.ts";
import type { Config } from "./config.ts";
import type { FetchLike } from "./guesty.ts";
import type { Store } from "./store.ts";

const KEYS_TTL_MS = 24 * 3600_000;
const REFETCH_MIN_MS = 60_000;
const SKEW_S = 60;

export class SignatureVerifier {
  private readonly cfg: Config;
  private readonly fetchImpl: FetchLike;
  private readonly store: Store;
  private readonly now: () => number;
  private keys: { jwks: Jwks; at: number } | null = null;

  constructor(cfg: Config, fetchImpl: FetchLike, store: Store, now: () => number = Date.now) {
    this.cfg = cfg;
    this.fetchImpl = fetchImpl;
    this.store = store;
    this.now = now;
  }

  private async keySet(refresh: boolean): Promise<Jwks> {
    if (this.keys && !refresh && this.now() - this.keys.at < KEYS_TTL_MS) return this.keys.jwks;
    if (this.keys && refresh && this.now() - this.keys.at < REFETCH_MIN_MS) return this.keys.jwks;
    try {
      const res = await this.fetchImpl(this.cfg.bizplugKeysUrl, { method: "GET", headers: { accept: "application/json" }, signal: AbortSignal.timeout(5000), redirect: "manual" });
      if (!res.ok) throw new Error(String(res.status));
      const jwks = (await res.json()) as Jwks;
      if (!Array.isArray(jwks?.keys)) throw new Error("no keys");
      this.keys = { jwks, at: this.now() };
    } catch {
      if (!this.keys) throw new AdapterError("upstream_unavailable", "BizPlug's key set could not be read.");
    }
    return this.keys!.jwks;
  }

  /** Throws unless the request carries a valid, fresh, unused BizPlug signature for exactly this request. */
  async verify(method: string, url: URL, header: string | null, body: Buffer): Promise<void> {
    const fail = (why: string) => new AdapterError("unauthorized", `BizPlug's request signature was refused: ${why}.`);
    if (!header) throw fail("missing");
    if (header === "test") {
      if (this.cfg.testMode) return;
      throw fail("test signatures are off");
    }
    let r = verifyJws(header, await this.keySet(false));
    if (!r.ok && r.reason === "unknown_kid") r = verifyJws(header, await this.keySet(true));
    if (!r.ok) throw fail(r.reason);
    const p = r.payload;
    const now = Math.floor(this.now() / 1000);
    if (p.iss !== this.cfg.bizplugIssuer) throw fail("iss");
    if (p.aud !== this.cfg.baseUrl.toString().replace(/\/$/, "")) throw fail("aud");
    if (p.htm !== method) throw fail("htm");
    if (p.htu !== url.toString()) throw fail("htu");
    if (p.body_sha256 !== createHash("sha256").update(body).digest("base64url")) throw fail("body_sha256");
    if (typeof p.exp !== "number" || p.exp < now) throw fail("expired");
    if (typeof p.iat !== "number" || p.iat > now + SKEW_S) throw fail("iat");
    if (typeof p.jti !== "string" || p.jti.length < 8 || p.jti.length > 128) throw fail("jti");
    if (!(await this.store.rememberJti(p.jti, this.now() + 2 * 60_000))) throw fail("replayed");
  }
}
