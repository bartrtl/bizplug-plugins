/**
 * BizPlug's side of stay/1, for tests and try-outs: calls an adapter the way BizPlug does, every request signed
 * (stay/1 §2.2) with a key you hold. An adapter that trusts that key (development mode does, and a test's own
 * configuration) then makes every check it makes on BizPlug's real calls. Nothing here is used when an adapter runs.
 */
import { createHash, randomUUID, type KeyObject } from "node:crypto";
import { BIZPLUG_ISSUER } from "./config.ts";
import { publicJwk, signJws, type Jwks } from "./jws.ts";
import type { Handler } from "./app.ts";

export type Answer = {
  status: number;
  headers: Headers;
  /** The body when it is JSON, else null. */
  json: any; // eslint-disable-line @typescript-eslint/no-explicit-any
  text: string;
};

export type CallOptions = {
  /** The connection token, sent as `Authorization: Bearer`. */
  token?: string;
  body?: unknown;
  headers?: Record<string, string>;
  /** false: no signature. A text: that instead (`test`, or one made with `signature`). Default: signed as BizPlug signs. */
  signature?: string | false;
};

export type CallerOptions = {
  /** The listing's base_url, as the listing writes it. */
  baseUrl: string;
  /** The listing's id. */
  listing: string;
  /** The private key that stands in for BizPlug's. */
  key: KeyObject;
  kid?: string;
  issuer?: string;
  /** Where the requests go: an adapter's handler in this process. Without it, the network. */
  handle?: Handler;
  now?: () => number;
};

export type Caller = ReturnType<typeof createCaller>;

export function createCaller(o: CallerOptions) {
  const now = o.now ?? Date.now;
  const issuer = (o.issuer ?? BIZPLUG_ISSUER).replace(/\/+$/, "");
  const jwk = publicJwk(o.key, o.kid);
  const base = o.baseUrl.replace(/\/$/, "");
  const prefix = new URL(base).pathname.replace(/\/$/, "");

  /** `BizPlug-Signature` for one request. `over` replaces payload fields, to test what an adapter refuses. */
  function signature(method: string, path: string, body = "", over: Record<string, unknown> = {}, as: { typ?: string; key?: KeyObject; kid?: string } = {}): string {
    const iat = Math.floor(now() / 1000);
    return signJws(
      { iss: issuer, aud: o.baseUrl, htm: method, htu: `${base}${path}`, body_sha256: createHash("sha256").update(body).digest("base64url"), iat, exp: iat + 60, jti: randomUUID(), listing: o.listing, ...over },
      as.key ?? o.key,
      as.kid ?? jwk.kid!,
      as.typ ?? "bizplug-request+jwt",
    );
  }

  /** The `state` BizPlug opens a redirect connection's page with (stay/1 §10), valid 15 minutes. */
  function state(returnUrl: string, over: Record<string, unknown> = {}, as: { typ?: string; key?: KeyObject; kid?: string } = {}): string {
    return signJws(
      { kind: "partner-connect", listing: o.listing, plugin: "plugin_try", client: "client_try", return: returnUrl, exp: Math.floor(now() / 1000) + 15 * 60, nonce: randomUUID(), ...over },
      as.key ?? o.key,
      as.kid ?? jwk.kid!,
      as.typ ?? "bizplug-connect+jwt",
    );
  }

  async function send(method: string, path: string, headers: Record<string, string>, body?: string): Promise<Answer> {
    const res = o.handle
      ? await o.handle(new Request(`http://localhost${prefix}${path}`, { method, headers, body }))
      : await fetch(`${base}${path}`, { method, headers, body, redirect: "manual", signal: AbortSignal.timeout(25_000) });
    const text = await res.text();
    let json: unknown = null;
    if (res.headers.get("content-type")?.includes("json")) {
      try {
        json = JSON.parse(text);
      } catch {
        json = null;
      }
    }
    return { status: res.status, headers: res.headers, json, text };
  }

  /** One stay/1 call, with the headers BizPlug sends. */
  function call(method: "GET" | "POST" | "DELETE", path: string, options: CallOptions = {}): Promise<Answer> {
    const text = options.body === undefined ? "" : JSON.stringify(options.body);
    const sig = options.signature === undefined ? signature(method, path, text) : options.signature;
    return send(
      method,
      path,
      {
        "bizplug-contract": "stay/1",
        "user-agent": "BizPlug/1.0 (+https://www.bizplug.ai)",
        ...(text ? { "content-type": "application/json; charset=utf-8" } : {}),
        ...(sig ? { "bizplug-signature": sig } : {}),
        ...(options.token ? { authorization: `Bearer ${options.token}` } : {}),
        ...options.headers,
      },
      text || undefined,
    );
  }

  /** A guest's or a business's browser: a plain GET, nothing signed. */
  const browse = (path: string, headers: Record<string, string> = {}) => send("GET", path, headers);

  return { call, browse, signature, state, base, issuer, jwks: { keys: [jwk] } as Jwks };
}

/** The payload of a compact JWS, unchecked: for looking at an offer in a test. */
export const payloadOf = (jws: string): Record<string, unknown> => JSON.parse(Buffer.from(jws.split(".")[1], "base64url").toString("utf8"));
