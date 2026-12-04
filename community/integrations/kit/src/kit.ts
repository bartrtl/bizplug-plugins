/**
 * What an adapter builds on. Nothing here needs a database:
 *
 *   tokens   a connection is sealed inside its own connection token. BizPlug keeps the token and cannot read it;
 *            the adapter holds the key and keeps no copy. A token alone opens nothing where BizPlug's signature is
 *            required (config.ts: requireSignedReads), and what was never stored cannot leak from a store.
 *   read     a stay, a calendar range and a guest, checked as stay/1 defines them (stay.ts).
 *   offers   an offer id carries, sealed, the connection it was made for and whatever the adapter needs again at
 *            /v1/book, so a quote made by one instance is booked by any other.
 *   links    a /go link carries its own target, end time and connection, sealed: it cannot be made by anyone else,
 *            so it is not an open redirect, and it still works after a restart.
 *   refs     a booking id names the booking in the booking system and is tagged for its connection: nobody else's
 *            token opens it.
 *
 * What does need remembering (a used signature, a booking being made, a renewed access token) goes to `store`, a
 * key-value store that is memory unless one is configured (store.ts).
 */
import { createHash, randomBytes } from "node:crypto";
import { b64u, fromB64u } from "./b64.ts";
import { AdapterError, bad } from "./errors.ts";
import { signJws, verifyJws } from "./jws.ts";
import { SignatureVerifier, type FetchLike } from "./signature.ts";
import { isoSeconds, readCalendar, readGuest, readStay, type Stay } from "./stay.ts";
import { MemoryKv, scoped, type Kv } from "./store.ts";
import { MAC_BYTES, Vault } from "./vault.ts";
import type { KitConfig } from "./config.ts";

/** A connection as its token carries it: what the adapter put in, and the id the kit gave it. */
export type Conn<T> = T & { readonly id: string };

/** stay/1 §2.1: a connection token is at most this long. */
export const MAX_TOKEN = 2048;
/** stay/1 §7.1: a booking id is at most this long. */
export const MAX_BOOKING_ID = 128;
/** stay/1 §6.1: an offer is valid at most this long. */
const MAX_OFFER_MS = 15 * 60_000;
/** How long this process trusts its last look at whether a connection was disconnected. */
const REVOKED_CHECK_MS = 60_000;
const MAX_REMEMBERED = 20_000;

export type SignedOffer = { kind: "signed_verified_stay_offer"; protocol_version: "0.1"; offer: Record<string, unknown>; signature: { jws: string } };

export type KitDeps = { store?: Kv; fetch?: FetchLike; now?: () => number };

export type Kit<T extends object> = ReturnType<typeof createKit<T>>;

function remember<K, V>(map: Map<K, V>, key: K, value: V) {
  // Oldest out first: the map never grows past MAX_REMEMBERED.
  map.delete(key);
  if (map.size >= MAX_REMEMBERED) map.delete(map.keys().next().value!);
  map.set(key, value);
}

export function createKit<T extends object>(cfg: KitConfig, deps: KitDeps = {}) {
  const now = deps.now ?? Date.now;
  const fetchImpl: FetchLike = deps.fetch ?? ((url, init) => fetch(url, init));
  const store = scoped(deps.store ?? new MemoryKv(now), `${cfg.listingId}:`);
  const vault = new Vault(cfg.secretKeys, cfg.listingId);
  const signatures = new SignatureVerifier(cfg, fetchImpl, store, now);
  const base = cfg.baseUrl.toString().replace(/\/$/, "");
  const prefix = `${cfg.tokenPrefix}_`;

  /** Connections this process saw working, and when it last asked the store about them. */
  const seenLive = new Map<string, number>();
  const seenRevoked = new Map<string, true>();

  const tokens = {
    /** A new connection id: random, never shown outside a sealed token. */
    newId: () => b64u(randomBytes(12)),

    /** The connection token for `conn`: everything in it, sealed. Refused (400) when it would pass 2,048 characters. */
    issue(conn: Conn<T>): string {
      const token = prefix + vault.sealText("connection", JSON.stringify(conn));
      if (token.length > MAX_TOKEN) throw bad("These connection details do not fit in a connection token: give fewer ids or a shorter address, or leave the list of ids empty to offer everything.");
      return token;
    },

    /** The connection a token carries, or null when this adapter did not issue it (or no longer has its key). */
    open(token: string): Conn<T> | null {
      if (token.length > MAX_TOKEN || !token.startsWith(prefix)) return null;
      const text = vault.openText("connection", token.slice(prefix.length));
      if (text === null) return null;
      try {
        const conn = JSON.parse(text) as Conn<T>;
        return conn && typeof conn === "object" && typeof conn.id === "string" && conn.id ? conn : null;
      } catch {
        return null;
      }
    },
  };

  /**
   * True once a connection was disconnected (DELETE /v1/connect), on any instance that shares the store. A "no" is
   * remembered for a minute, so a busy connection costs the store one look a minute. `fresh` asks the store now:
   * for the rare step that must not act for a connection another instance ended a moment ago (spending one of a
   * booking system's few access tokens, writing back tokens a disconnect just removed).
   */
  async function revoked(id: string, options: { fresh?: boolean } = {}): Promise<boolean> {
    if (seenRevoked.has(id)) return true;
    const at = seenLive.get(id);
    if (!options.fresh && at !== undefined && now() - at < REVOKED_CHECK_MS && now() >= at) return false;
    const gone = (await store.get(`revoked:${id}`)) !== null;
    if (gone) remember(seenRevoked, id, true);
    else remember(seenLive, id, now());
    return gone;
  }

  async function revoke(id: string): Promise<void> {
    // The store first: when it cannot be written, nothing has changed and the caller is told to try again.
    await store.set(`revoked:${id}`, "1");
    seenLive.delete(id);
    remember(seenRevoked, id, true);
  }

  /** The connection a request's `Authorization: Bearer` names. 401 when the token is not this adapter's, or was disconnected. */
  async function connection(req: Request): Promise<Conn<T>> {
    const m = /^Bearer (\S{16,2048})$/.exec(req.headers.get("authorization") ?? "");
    const conn = m ? tokens.open(m[1]) : null;
    if (!conn || (await revoked(conn.id))) throw new AdapterError("unauthorized", "Unknown or revoked connection token.");
    return conn;
  }

  /** What BizPlug asks about, checked as stay/1 defines it; each throws a 400 that names the field (stay.ts). */
  const read = {
    /** The stay of POST /v1/quote and POST /v1/book. */
    stay: (body: Record<string, unknown>) => readStay(body, now()),
    /** The unit and the days of GET /v1/calendar, at most 62. */
    calendar: (url: URL) => readCalendar(url),
    /** The guest of POST /v1/book. */
    guest: (body: Record<string, unknown>) => readGuest(body),
  };

  const offers = {
    /**
     * A new offer id for a quote made for `conn`. `keep` is whatever the adapter needs again at /v1/book (the booking
     * system's own quote id): it travels sealed inside the id, so no instance has to remember the quote.
     */
    id(conn: Conn<T>, keep: unknown = null): string {
      return vault.sealText("offer", JSON.stringify([conn.id, keep]));
    },

    /**
     * The part of an offer that stay/1 fixes (§6.1), for the stay asked: who signs it, for which listing, from when
     * until when (ten minutes unless `validMs` says otherwise, never more than fifteen), and a new offer id for this
     * connection (`keep`: see `id`). The adapter adds `property`, `availability`, `price`, `rules` and `booking`.
     */
    draft(conn: Conn<T>, stay: Stay, options: { keep?: unknown; validMs?: number } = {}): Record<string, unknown> {
      const made = now();
      return {
        kind: "verified_stay_offer",
        protocol_version: "0.1",
        canonical_domain: cfg.baseUrl.hostname,
        node_id: cfg.listingId,
        offer_id: offers.id(conn, options.keep ?? null),
        generated_at: isoSeconds(made),
        valid_until: isoSeconds(made + Math.min(Math.max(options.validMs ?? 10 * 60_000, 1000), MAX_OFFER_MS)),
        request: { check_in: stay.check_in, check_out: stay.check_out, guests: stay.adults + stay.children, unit: stay.unit, adults: stay.adults, children: stay.children },
        agent_permission: { may_quote_as_official_direct_offer: true },
      };
    },

    /** The envelope stay/1 §6.1 asks for: the offer and its compact JWS, signed with the adapter's key. */
    sign(offer: Record<string, unknown>): SignedOffer {
      return { kind: "signed_verified_stay_offer", protocol_version: "0.1", offer, signature: { jws: signJws(offer, cfg.signingKey, cfg.publicKey.kid!) } };
    },

    /**
     * At /v1/book: the offer BizPlug sent back, when this adapter signed it, made it for this connection and signed
     * that the stay is available, with what `id` kept. Throws 400 otherwise.
     */
    read<K = unknown>(conn: Conn<T>, jws: unknown): { offer: Record<string, unknown>; kept: K; key: string } {
      const v = verifyJws(jws, { keys: [cfg.publicKey] });
      const text = v.ok && typeof v.payload.offer_id === "string" ? vault.openText("offer", v.payload.offer_id) : null;
      if (!v.ok || text === null) throw bad("offer is not a quote this adapter signed.");
      let inside: unknown;
      try {
        inside = JSON.parse(text);
      } catch {
        inside = null;
      }
      if (!Array.isArray(inside) || inside[0] !== conn.id) throw bad("offer is not a quote for this connection.");
      // An offer that signs "not available" carries no price to book.
      if ((v.payload.availability as { available?: unknown } | undefined)?.available !== true) throw bad("offer is not a quote that can be booked.");
      return { offer: v.payload, kept: inside[1] as K, key: offers.key(v.payload.offer_id as string) };
    },

    /** A short name for an offer id, for what the store remembers about it ("this quote already became a request"). */
    key: (offerId: string): string => b64u(createHash("sha256").update(offerId).digest().subarray(0, 16)),

    /** When the offer stops being bookable (ms), from its signed `valid_until`. */
    validUntil(offer: Record<string, unknown>): number {
      const at = typeof offer.valid_until === "string" ? Date.parse(offer.valid_until) : NaN;
      return Number.isNaN(at) ? 0 : at;
    },

    /** True when the stay BizPlug asks to book is the one the offer was signed for. */
    sameStay(offer: Record<string, unknown>, stay: { unit: unknown; check_in: string; check_out: string; adults: number; children: number }): boolean {
      const r = offer.request as Record<string, unknown> | undefined;
      return Boolean(r) && r!.unit === stay.unit && r!.check_in === stay.check_in && r!.check_out === stay.check_out && r!.adults === stay.adults && r!.children === stay.children;
    },
  };

  const links = {
    /**
     * `<base_url>/go/<sealed>`: forwards a guest to `target` until `until` (ms), unless the connection it was made
     * for has been disconnected by then. Only this adapter can make one.
     */
    mint(conn: Conn<T>, target: string, until: number): string {
      return `${base}/go/${vault.sealText("link", `${Math.ceil(until / 1000).toString(36)} ${conn.id} ${target}`)}`;
    },

    /** Where a link forwards to and whose it is, or null when it is not this adapter's or its time is up. */
    open(id: string): { target: string; connectionId: string } | null {
      const m = /^([0-9a-z]{1,12}) (\S+) ([^\s]+)$/.exec(vault.openText("link", id) ?? "");
      if (!m) return null;
      return Number.parseInt(m[1], 36) * 1000 > now() ? { connectionId: m[2], target: m[3] } : null;
    },
  };

  const refs = {
    /**
     * A booking id BizPlug is given: `parts` (the booking system's own id, a total...) readable by this adapter
     * later, with a tag only it can make for this connection and `kind`. The same parts always make the same id.
     */
    mint(conn: Conn<T>, kind: string, parts: (string | number)[]): string {
      const texts = parts.map(String);
      if (texts.some((t) => /[\u0000-\u001f]/.test(t))) throw new Error("A booking id's parts are plain text.");
      const payload = texts.join("\u001f");
      const ref = b64u(Buffer.concat([Buffer.from(payload, "utf8"), vault.mac("ref", `${kind}\u001e${conn.id}\u001e${payload}`)]));
      if (ref.length > MAX_BOOKING_ID) throw new Error(`A booking id is at most ${MAX_BOOKING_ID} characters.`);
      return ref;
    },

    /** The parts of an id `mint` made for this connection and kind, or null. */
    open(conn: Conn<T>, kind: string, ref: string): string[] | null {
      if (!/^[A-Za-z0-9_-]{23,128}$/.test(ref)) return null;
      const raw = fromB64u(ref);
      if (raw.length <= MAC_BYTES || b64u(raw) !== ref) return null;
      const payload = raw.subarray(0, raw.length - MAC_BYTES).toString("utf8");
      return vault.macOk("ref", `${kind}\u001e${conn.id}\u001e${payload}`, raw.subarray(raw.length - MAC_BYTES)) ? payload.split("\u001f") : null;
    },
  };

  /** Secrets that must be remembered (a booking system's renewed access token): sealed for their own key in the store. */
  const secrets = {
    async get(key: string): Promise<string | null> {
      const sealed = await store.get(key);
      return sealed === null ? null : vault.openText("store", sealed, key);
    },
    set: (key: string, value: string, ttlMs?: number) => store.set(key, vault.sealText("store", value, key), ttlMs),
    /**
     * A name for a store entry that belongs to a secret, such as the access token a booking system gives for one
     * client id and secret: the same parts always give the same name, on every instance, and without this adapter's
     * key a name cannot be made or tested against a guess, so a copy of the store says nothing about the parts.
     * It follows the first secret key: after a key change an entry is looked for under a new name, and what was
     * kept under the old one ends by its own lifetime.
     */
    name: (...parts: string[]): string => b64u(vault.mac("name", parts.map((p) => `${p.length}:${p}`).join(""))),
  };

  return {
    cfg,
    now,
    fetch: fetchImpl,
    /** This adapter's part of the store: every key it writes is under its own id. */
    store,
    vault,
    signatures,
    /** base_url without a closing slash. */
    base,
    host: cfg.baseUrl.hostname,
    tokens,
    connection,
    revoke,
    revoked,
    read,
    offers,
    links,
    refs,
    secrets,
  };
}
