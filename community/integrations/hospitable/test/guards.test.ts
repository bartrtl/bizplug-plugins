/** The guards around the adapter: BizPlug's signature on every call, the secret key and its change, the configuration, time. */
import { test } from "node:test";
import assert from "node:assert/strict";
import { loadConfig } from "../src/config.ts";
import { auth, BASE, bizplugSignature, connectState, fakeHospitable, makeApp, OAUTH_ENV, PAT, RETURN, secrets, UNIT } from "./helpers.ts";

const STAY = { unit: UNIT, check_in: "2027-03-12", check_out: "2027-03-15", adults: 2, children: 1 };
const CAL = `/v1/calendar?unit=${UNIT}&from=2027-03-10&to=2027-03-11`;
type App = ReturnType<typeof makeApp>;

// ---------------------------------------------------------------- BizPlug's signature

test("every call needs BizPlug's signature: a connection token alone opens nothing", async () => {
  const app = makeApp();
  const t = await app.connect();
  const signed = (path: string, signedPath = path) => app.handle(new Request(`http://localhost${path}`, { headers: { ...auth(t), "bizplug-signature": bizplugSignature("GET", signedPath) } }));
  assert.equal((await signed(CAL)).status, 200);
  // The query is part of what is signed.
  assert.equal((await signed(CAL.replace("03-11", "03-12"), CAL)).status, 401);
  // Whoever holds only the token (a leaked log, a copy of BizPlug's database) reads nothing, books nothing and
  // disconnects nothing.
  const asked = app.hospitable.calls.length;
  for (const [method, target] of [["GET", CAL], ["GET", "/v1/units"], ["GET", "/v1/status"], ["POST", "/v1/quote"], ["POST", "/v1/book"], ["DELETE", "/v1/connect"]] as const) {
    const res = await app.handle(new Request(`http://localhost${target}`, { method, headers: auth(t), ...(method === "POST" ? { body: JSON.stringify(STAY) } : {}) }));
    assert.equal(res.status, 401, `${method} ${target}`);
    assert.match((await res.json()).error.message, /signature was refused: missing/);
  }
  assert.equal(app.hospitable.calls.length, asked, "and Hospitable was asked nothing");
  assert.equal((await app.call("GET", "/v1/status", undefined, auth(t))).status, 200, "the token still works for BizPlug");
});

test("REQUIRE_SIGNED_READS=off lets the token alone read, never connect, book or disconnect", async () => {
  const app = makeApp(fakeHospitable(), { REQUIRE_SIGNED_READS: "off" });
  const t = await app.connect();
  const unsigned = (on: App, method: string, target: string, body?: unknown, token = t) =>
    on.handle(new Request(`http://localhost${target}`, { method, headers: token ? auth(token) : {}, ...(body ? { body: JSON.stringify(body) } : {}) }));
  for (const read of ["/v1/units", "/v1/status", CAL]) assert.equal((await unsigned(app, "GET", read)).status, 200, read);
  const q = await unsigned(app, "POST", "/v1/quote", STAY);
  assert.equal(q.status, 200);
  const jws = (await q.json()).offer.signature.jws;
  // Reads are open to whoever holds the token, not to everyone.
  assert.equal((await unsigned(app, "GET", "/v1/units", undefined, "")).status, 401);
  assert.equal((await unsigned(app, "POST", "/v1/book", { method: "partner_link", offer: jws, ...STAY })).status, 401);
  assert.equal((await unsigned(app, "POST", "/v1/connect", { fields: { access_token: PAT } })).status, 401);
  assert.equal((await unsigned(app, "DELETE", "/v1/connect")).status, 401);
  assert.equal((await unsigned(app, "GET", "/v1/status")).status, 200, "the refused disconnect disconnected nothing");
  // The same where businesses sign in: the one-time code is exchanged for BizPlug only, and a refused call does not
  // spend it.
  const signIn = makeApp(fakeHospitable(), { ...OAUTH_ENV, REQUIRE_SIGNED_READS: "off" });
  const s = await signIn.signIn();
  assert.equal((await unsigned(signIn, "POST", "/v1/connect/token", { code: s.code, state: s.state }, "")).status, 401);
  const r = await signIn.call("POST", "/v1/connect/token", { code: s.code, state: s.state });
  assert.equal(r.status, 200);
  assert.equal((await unsigned(signIn, "GET", CAL, undefined, r.json.connection_token)).status, 200);
  assert.equal((await unsigned(signIn, "DELETE", "/v1/connect", undefined, r.json.connection_token)).status, 401);
  // A typo does not quietly switch the check off.
  assert.throws(() => makeApp(fakeHospitable(), { REQUIRE_SIGNED_READS: "of" }), /must be on or off/);
});

test("when BizPlug's keys cannot be read, a signed call answers 503, not 401, and a sign-in does not start", async () => {
  const h = fakeHospitable({ on: (c) => (c.url.includes("bizplug-keys") ? new Response("down", { status: 500 }) : undefined) });
  const app = makeApp(h);
  const r = await app.call("POST", "/v1/connect", { fields: { access_token: PAT } });
  assert.equal(r.status, 503);
  assert.equal(r.json.error.code, "upstream_unavailable");
  assert.equal(h.to("/v2/").length, 0, "Hospitable was not asked");
  const signIn = makeApp(h, OAUTH_ENV);
  const start = await signIn.browse(`/connect?state=${encodeURIComponent(connectState())}&return_url=${encodeURIComponent(RETURN)}`);
  assert.equal(start.status, 503);
  assert.equal(start.location, null);
  assert.deepEqual(signIn.watched.keys(), [], "no attempt was started");
});

// ---------------------------------------------------------------- the secret key

test("changing the secret key: the old one keeps opening what it sealed until it is dropped", async () => {
  const h = fakeHospitable();
  const before = secrets();
  const old = makeApp(h, before);
  const token = await old.connect();
  const link = (await old.call("POST", "/v1/quote", STAY, auth(token))).json.offer.offer.booking.direct_booking_url as string;
  const next = secrets().CONNECTION_SECRET_KEY!;
  // The new key seals, the previous one still opens: no business has to connect again, and a guest's link still forwards.
  const turned = makeApp(h, { ...before, CONNECTION_SECRET_KEY: next, CONNECTION_SECRET_KEY_PREVIOUS: before.CONNECTION_SECRET_KEY });
  assert.equal((await turned.call("GET", "/v1/status", undefined, auth(token))).status, 200);
  assert.equal((await turned.browse(link)).status, 302);
  const fresh = await turned.connect();
  // Once the old key is dropped, what it sealed is closed for good; what the new key sealed stays open.
  const after = makeApp(h, { ...before, CONNECTION_SECRET_KEY: next });
  assert.equal((await after.call("GET", "/v1/status", undefined, auth(token))).status, 401);
  assert.equal((await after.browse(link)).status, 404);
  assert.equal((await after.call("GET", "/v1/status", undefined, auth(fresh))).status, 200);
});

test("changing the secret key where businesses signed in: their tokens open with the old key, and a renewal seals them with the new one", async () => {
  const h = fakeHospitable();
  const first = secrets();
  const second = secrets().CONNECTION_SECRET_KEY!;
  const old = makeApp(h, { ...first, ...OAUTH_ENV });
  const share = { store: old.store, now: old.clock };
  const { token } = await old.connectOAuth();
  const cal = (app: App) => app.call("GET", CAL, undefined, auth(token));
  const turned = makeApp(h, { ...first, ...OAUTH_ENV, CONNECTION_SECRET_KEY: second, CONNECTION_SECRET_KEY_PREVIOUS: first.CONNECTION_SECRET_KEY }, undefined, share);
  assert.equal((await cal(turned)).status, 200);
  assert.equal(h.tokenCalls(), 1, "with the tokens the old key sealed: the change renewed nothing");
  old.advance(12 * 3600_000);
  assert.equal((await cal(turned)).status, 200);
  assert.equal(h.tokenCalls(), 2);
  // The renewed tokens are sealed with the new key. An instance that was given it, even only as a key to open with,
  // uses them. One that was not cannot read them, so every instance gets the new key before any instance seals with it.
  const ready = makeApp(h, { ...first, ...OAUTH_ENV, CONNECTION_SECRET_KEY_PREVIOUS: second }, undefined, share);
  assert.equal((await cal(ready)).status, 200);
  assert.equal(h.tokenCalls(), 2, "not renewed again");
  const behind = await cal(old);
  assert.equal(behind.status, 401);
  assert.match(behind.json.error.message, /no longer kept/);
  // Dropping the old key ends the connections made with it: the connection token BizPlug holds no longer opens.
  const after = makeApp(h, { ...first, ...OAUTH_ENV, CONNECTION_SECRET_KEY: second }, undefined, share);
  assert.equal((await cal(after)).status, 401);
  assert.equal(h.tokenCalls(), 2);
});

// ---------------------------------------------------------------- configuration

test("the configuration refuses what would be unsafe", () => {
  const env = { ADAPTER_BASE_URL: BASE, ...secrets() };
  assert.throws(() => loadConfig({ ...env, ADAPTER_BASE_URL: "http://adapter.example" }), /https/);
  assert.throws(() => loadConfig({ ...env, CONNECTION_SECRET_KEY: "c2hvcnQ=" }), /32 bytes/);
  assert.throws(() => loadConfig({ ...env, CONNECTION_SECRET_KEY_PREVIOUS: "c2hvcnQ=" }), /CONNECTION_SECRET_KEY_PREVIOUS must be 32 bytes/);
  assert.throws(() => loadConfig({ ...env, ADAPTER_SIGNING_KEY: "" }), /not set/);
  // Every business's access token is sent to the first address, the vendor's secret to the second.
  assert.throws(() => loadConfig({ ...env, HOSPITABLE_API_BASE: "http://api.hospitable.example/v2" }), /HOSPITABLE_API_BASE must be https/);
  assert.throws(() => loadConfig({ ...env, HOSPITABLE_AUTH_BASE: "http://auth.hospitable.example" }), /HOSPITABLE_AUTH_BASE must be https/);
  assert.throws(() => loadConfig({ ...env, HOSPITABLE_API_BASE: "https://user:word@api.hospitable.example/v2" }), /must not carry a user name or password/);
  // Plain http only to this machine, and only when the adapter itself is on it.
  assert.throws(() => loadConfig({ ...env, HOSPITABLE_API_BASE: "http://127.0.0.1:9000/v2" }), /HOSPITABLE_API_BASE must be https/);
  assert.equal(loadConfig({ ...env, ADAPTER_BASE_URL: "http://localhost:8787", HOSPITABLE_API_BASE: "http://127.0.0.1:9000/v2/" }).hospitableApi, "http://127.0.0.1:9000/v2");
  assert.throws(() => loadConfig({ ...env, HOSPITABLE_CLIENT_SECRET: "only-one" }), /both/);
  const cfg = loadConfig(env);
  assert.equal(cfg.listingId, "hospitable");
  assert.equal(cfg.tokenPrefix, "hsp");
  assert.equal(cfg.hospitableApi, "https://public.api.hospitable.com/v2");
  assert.equal(cfg.oauth, null);
  assert.deepEqual(cfg.bookingHosts, ["booking.hospitable.com"]);
  assert.equal(cfg.testMode, false);
  assert.equal(cfg.requireSignedReads, true);
  const vendor = loadConfig({ ...env, ...OAUTH_ENV, HOSPITABLE_AUTH_BASE: "https://auth.hospitable.example/", HOSPITABLE_BOOKING_HOSTS: "Booking.Hospitable.com, stay.example" });
  assert.deepEqual(vendor.oauth, { clientId: "vendor-id", clientSecret: "vendor-secret", authorizeUrl: "https://auth.hospitable.example/oauth/authorize", tokenUrl: "https://auth.hospitable.example/oauth/token" });
  assert.deepEqual(vendor.bookingHosts, ["booking.hospitable.com", "stay.example"]);
});

test("a business's access goes only to Hospitable's API, the vendor's secret only to Hospitable's sign-in service", async () => {
  const h = fakeHospitable();
  const app = makeApp(h);
  const t = await app.connect();
  await app.call("POST", "/v1/quote", STAY, auth(t));
  const signIn = makeApp(h, OAUTH_ENV);
  const { token } = await signIn.connectOAuth();
  await signIn.call("POST", "/v1/quote", STAY, auth(token));
  signIn.advance(12 * 3600_000);
  assert.equal((await signIn.call("GET", CAL, undefined, auth(token))).status, 200);
  assert.equal(h.tokenCalls(), 2, "a code exchange and a renewal are among the calls looked at");
  for (const c of h.calls) {
    const body = JSON.stringify(c.body ?? "");
    if (c.auth) assert.ok(c.url.startsWith("https://public.api.hospitable.com/v2/"), `a Bearer token was sent to ${c.url}`);
    if (/vendor-secret|ref-\d|hosp-code/.test(body)) assert.equal(c.url, "https://auth.hospitable.com/oauth/token");
    assert.ok(!/pat-good|acc-\d|ref-\d|vendor-secret/.test(c.url), `nothing secret in an address: ${c.url}`);
    assert.ok(!c.url.includes(t) && !c.url.includes(token) && !body.includes(t) && !body.includes(token), "a connection token is sent nowhere");
  }
  assert.deepEqual([...new Set(h.calls.map((c) => new URL(c.url).host))].sort(), ["auth.hospitable.com", "public.api.hospitable.com", "www.bizplug.ai"]);
});

// ---------------------------------------------------------------- time, and what an answer may carry

test("a call that takes longer than BizPlug waits is answered 503 in time, and what went on afterwards keeps nothing", async () => {
  const h = fakeHospitable({ on: async (c) => (c.url.endsWith("/quote") ? (await new Promise((r) => setTimeout(r, 400)), undefined) : undefined) });
  const app = makeApp(h, {}, { read: 80, write: 5_000 });
  const token = await app.connect();
  const started = Date.now();
  const r = await app.call("POST", "/v1/quote", STAY, auth(token));
  assert.equal(r.status, 503);
  assert.equal(r.json.error.code, "upstream_unavailable");
  assert.ok(Date.now() - started < 300);
  assert.equal(r.headers.get("retry-after"), "5");
  // The quote that was still being made ends on its own.
  await new Promise((r) => setTimeout(r, 450));
  assert.equal(h.to("/quote").length, 1);
  assert.deepEqual(app.watched.keys(), []);
});

test("an answer names a few of many: 50 property ids Hospitable does not have make a message that fits", async () => {
  const app = makeApp();
  const ids = Array.from({ length: 50 }, (_, i) => `aaaaaaaa-aaaa-4aaa-8aaa-${String(i).padStart(12, "0")}`);
  const r = await app.call("POST", "/v1/connect", { fields: { access_token: PAT, property_ids: ids.join(",") } });
  assert.equal(r.status, 400);
  assert.match(r.json.error.message, /^Hospitable has no property aaaaaaaa-aaaa-4aaa-8aaa-000000000000, .*-000000000004 and 45 more among this account's first 1,000\.$/);
  assert.ok(r.json.error.message.length <= 300, "stay/1 allows a message 300 characters");
  assert.equal((await app.call("POST", "/v1/connect", { fields: { access_token: PAT, property_ids: [...ids, ids[0].replace("a", "b")].join(",") } })).status, 400, "51 ids are not read at all");
});
