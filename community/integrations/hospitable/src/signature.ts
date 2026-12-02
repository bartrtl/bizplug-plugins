/**
 * What BizPlug signs (stay/1 §2.2 and §10), checked against BizPlug's key set:
 *
 * - `BizPlug-Signature`, a compact JWS (EdDSA, `typ: bizplug-request+jwt`) over
 *   { iss, aud, htm, htu, body_sha256, iat, exp, jti, listing }. Checked: signature, typ, iss, aud (this adapter's
 *   base_url), listing, method, full URL, body hash, expiry, and the jti not seen in the last 2 minutes.
 * - The `state` of a redirect connection (`typ: bizplug-connect+jwt`), which names the listing and the return URL.
 */
import { createHash } from "node:crypto";
import { AdapterError } from "./errors.ts";
import { verifyJws, type Jwks } from "./jws.ts";
import type { Config } from "./config.ts";
import type { FetchLike } from "./hospitable.ts";
import type { Store } from "./store.ts";

const KEYS_TTL_MS = 24 * 3600_000;
const REFETCH_MIN_MS = 60_000;
const SKEW_S = 60;
const MAX_LIFE_S = 120;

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

  /** The payload of a JWS BizPlug signed for `typ`, or the reason it is refused. */
  private async open(jws: string, typ: string): Promise<{ ok: true; payload: Record<string, unknown> } | { ok: false; reason: string }> {
    let r = verifyJws(jws, await this.keySet(false));
    if (!r.ok && r.reason === "unknown_kid") r = verifyJws(jws, await this.keySet(true));
    if (!r.ok) return { ok: false, reason: r.reason };
    if (r.typ !== typ) return { ok: false, reason: "typ" };
    return { ok: true, payload: r.payload };
  }

  /** Throws unless the request carries a valid, fresh, unused BizPlug signature for exactly this request. */
  async verify(method: string, url: URL, header: string | null, body: Buffer): Promise<void> {
    const fail = (why: string) => new AdapterError("unauthorized", `BizPlug's request signature was refused: ${why}.`);
    if (!header) throw fail("missing");
    if (header === "test") {
      if (this.cfg.testMode) return;
      throw fail("test signatures are off");
    }
    const r = await this.open(header, "bizplug-request+jwt");
    if (!r.ok) throw fail(r.reason);
    const p = r.payload;
    const now = Math.floor(this.now() / 1000);
    if (p.iss !== this.cfg.bizplugIssuer) throw fail("iss");
    // BizPlug sends the listing's base_url as written; a listing may write a bare host with a closing slash.
    if (typeof p.aud !== "string" || p.aud.replace(/\/$/, "") !== this.cfg.baseUrl.toString().replace(/\/$/, "")) throw fail("aud");
    if (p.listing !== this.cfg.listingId) throw fail("listing");
    if (p.htm !== method) throw fail("htm");
    if (p.htu !== url.toString()) throw fail("htu");
    if (p.body_sha256 !== createHash("sha256").update(body).digest("base64url")) throw fail("body_sha256");
    if (typeof p.exp !== "number" || p.exp < now) throw fail("expired");
    if (typeof p.iat !== "number" || p.iat > now + SKEW_S) throw fail("iat");
    // BizPlug signs for 60 seconds. A longer life is refused, so a signature cannot outlive the memory of its jti.
    if (p.exp - p.iat > MAX_LIFE_S || p.exp > now + MAX_LIFE_S + SKEW_S) throw fail("lifetime");
    if (typeof p.jti !== "string" || p.jti.length < 8 || p.jti.length > 128) throw fail("jti");
    if (!(await this.store.rememberJti(p.jti, Math.max(p.exp * 1000, this.now()) + 2 * 60_000))) throw fail("replayed");
  }

  /**
   * A redirect connection's `state` (stay/1 §10): signed by BizPlug for this listing, not expired, and naming the same
   * return URL as the one in the address, which must be on BizPlug's own site. Returns when it expires (ms), or null.
   */
  async connectState(state: string, returnUrl: string): Promise<{ expiresAt: number } | null> {
    if (!state || state.length > 4096 || !returnUrl || returnUrl.length > 2048) return null;
    const r = await this.open(state, "bizplug-connect+jwt");
    if (!r.ok) return null;
    const p = r.payload;
    if (p.listing !== this.cfg.listingId || p.return !== returnUrl) return null;
    if (typeof p.exp !== "number" || p.exp * 1000 <= this.now()) return null;
    let u: URL;
    try {
      u = new URL(returnUrl);
    } catch {
      return null;
    }
    if (u.origin !== new URL(this.cfg.bizplugIssuer).origin || u.username || u.password) return null;
    return { expiresAt: Math.min(p.exp * 1000, this.now() + 15 * 60_000) };
  }
}
