/**
 * The BizPlug adapter kit: everything a stay/1 adapter needs that is not about its booking system.
 *
 *   createKit        sealed connection tokens, offers, booking links and booking ids; BizPlug's signature; the store;
 *                    a stay, a calendar range and a guest read as stay/1 defines them
 *   toMinor ...      money in stay/1's minor units, or null where a currency cannot be passed on safely
 *   createStayApp    stay/1's routes, limits and error format around the adapter's own functions
 *   run, main        node:http, one adapter or several in one process; `--dev` for a try-out with nothing to set
 *
 * No dependencies: node:crypto, node:http and, only when STORE_URL asks for it, node:sqlite, node:net or the
 * `mongodb` package.
 */
export { b64u, fromB64u } from "./b64.ts";
export { AdapterError, bad, type ErrorCode } from "./errors.ts";
export { loadPrivateKey, publicJwk, signJws, thumbprint, verifyJws, type Jwk, type Jwks, type JwsResult } from "./jws.ts";
export { MAC_BYTES, Vault, type Purpose } from "./vault.ts";
export { MemoryKv, getJson, scoped, setJson, type Kv } from "./store.ts";
export { STORE_PREFIX, openStore } from "./stores.ts";
export { BIZPLUG_ISSUER, BIZPLUG_KEYS_URL, isLocalHost, loadKitConfig, serviceUrl, type AdapterIdentity, type Env, type KitConfig } from "./config.ts";
export { KEYS_MAX_AGE_MS, SignatureVerifier, type FetchLike } from "./signature.ts";
export { asMinor, fromMinor, minorDigits, priceable, toMinor } from "./money.ts";
export { CALENDAR_DAYS, DAY_MS, MAX_UNITS, UNIT_ID, dayNumber, isoDay, isoSeconds, publicHttps, readCalendar, readGuest, readStay, type CalendarRange, type Guest, type Stay } from "./stay.ts";
export { MAX_BOOKING_ID, MAX_TOKEN, createKit, type Conn, type Kit, type KitDeps, type SignedOffer } from "./kit.ts";
export { READ_DEADLINE_MS, WRITE_DEADLINE_MS, cap, createStayApp, errorResponse, json, page, plain, within, type Handler, type StayAdapter } from "./app.ts";
export { listener, main, mount, run, type AdapterModule, type Running } from "./server.ts";
export { DEV_DIR, DEV_KEYS_FILE, devEnv, devKeys, type DevKeys } from "./dev.ts";
export { demo } from "./demo.ts";
export { createCaller, payloadOf, type Answer, type CallOptions, type Caller, type CallerOptions } from "./caller.ts";
