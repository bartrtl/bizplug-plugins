/** The guards around the adapter: BizPlug's signature, the configuration, the secret key, the HTTP listener, and what is read from Guesty. */
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { connect as tcp } from "node:net";
import { test } from "node:test";
import { listener } from "../../kit/src/index.ts";
import { loadConfig } from "../src/config.ts";
import { isTokenError } from "../src/guesty.ts";
import { bookingHost, bookingPage, priceOf } from "../src/mapping.ts";
import { decimals, fromMinor, toMinor } from "../src/money.ts";
import { auth, BASE, bizplugSignature, brokenStore, CLIENT, CLIENT_ID, CLIENT_SECRET, fakeGuesty, fixture, GUEST, logged, makeApp, NOW, secrets, STAY, UNIT } from "./helpers.ts";

const CONNECT = JSON.stringify({ fields: CLIENT });
const post = (app: ReturnType<typeof makeApp>, signature: string | null, body = CONNECT) =>
  app.handle(new Request("http://localhost/v1/connect", { method: "POST", headers: signature === null ? {} : { "bizplug-signature": signature }, body }));

// ---------------------------------------------------------------- BizPlug's signature

test("a signed call is accepted once", async () => {
  const app = makeApp();
  const sig = bizplugSignature("POST", "/v1/connect", CONNECT);
  assert.equal((await post(app, sig)).status, 200);
  const again = await post(app, sig);
  assert.equal(again.status, 401, "the same jti twice is refused");
  assert.match((await again.json()).error.message, /replayed/);
  assert.equal(app.guesty.tokenCount(), 1, "and the replay cost no Guesty token");
});

test("a signature for anything else is refused, before Guesty is asked anything", async () => {
  const app = makeApp();
  const refused = async (sig: string | null, why: string, body = CONNECT) => {
    const r = await post(app, sig, body);
    assert.equal(r.status, 401, why);
    assert.match((await r.json()).error.message, new RegExp(why));
  };
  await refused(null, "missing");
  await refused("test", "test signatures are off");
  await refused("not-a-jws", "");
  await refused("a.b.c", "");
  await refused(bizplugSignature("POST", "/v1/connect", CONNECT, {}, NOW, { byStranger: true }), "signature");
  await refused(bizplugSignature("POST", "/v1/connect", CONNECT, {}, NOW, { typ: "bizplug-connect+jwt" }), "typ");
  await refused(bizplugSignature("POST", "/v1/connect", CONNECT, { iss: "https://evil.example" }), "iss");
  await refused(bizplugSignature("POST", "/v1/connect", CONNECT, { aud: "https://other.adapter.example" }), "aud");
  await refused(bizplugSignature("POST", "/v1/connect", CONNECT, { listing: "lodgify" }), "listing");
  await refused(bizplugSignature("GET", "/v1/connect", CONNECT), "htm");
  await refused(bizplugSignature("POST", "/v1/book", CONNECT), "htu");
  await refused(bizplugSignature("POST", "/v1/connect", "{}"), "body_sha256");
  await refused(bizplugSignature("POST", "/v1/connect", CONNECT, {}, NOW - 5 * 60_000), "expired");
  await refused(bizplugSignature("POST", "/v1/connect", CONNECT, {}, NOW + 5 * 60_000), "iat");
  await refused(bizplugSignature("POST", "/v1/connect", CONNECT, { exp: Math.floor(NOW / 1000) + 3600 }), "lifetime");
  await refused(bizplugSignature("POST", "/v1/connect", CONNECT, { exp: undefined }), "expired");
  await refused(bizplugSignature("POST", "/v1/connect", CONNECT, { jti: "x" }), "jti");
  assert.equal(app.guesty.calls.length, 0, "a client id and secret from an unsigned call never reach Guesty");
});

test("the audience may be written with a closing slash", async () => {
  const app = makeApp();
  assert.equal((await post(app, bizplugSignature("POST", "/v1/connect", CONNECT, { aud: `${BASE}/` }))).status, 200);
});

test("every call needs BizPlug's signature: a connection token alone opens nothing", async () => {
  const app = makeApp();
  const t = await app.connect();
  const path = `/v1/calendar?unit=${UNIT}&from=2027-03-10&to=2027-03-11`;
  const ok = await app.handle(new Request(`http://localhost${path}`, { headers: { ...auth(t), "bizplug-signature": bizplugSignature("GET", path) } }));
  assert.equal(ok.status, 200);
  // The query is part of what is signed.
  const moved = await app.handle(new Request(`http://localhost${path.replace("03-11", "03-12")}`, { headers: { ...auth(t), "bizplug-signature": bizplugSignature("GET", path) } }));
  assert.equal(moved.status, 401);
  const jws = (await app.call("POST", "/v1/quote", STAY, auth(t))).json.offer.signature.jws;
  const hold = (await app.call("POST", "/v1/book", { method: "bizplug_checkout", offer: jws, ...STAY, guest: GUEST }, auth(t))).json.id as string;
  const before = app.guesty.calls.length;
  // Whoever holds only the token (a leaked log, a stolen backup of BizPlug's) reads nothing, books nothing and
  // touches no booking.
  const targets = [["GET", path], ["GET", "/v1/units"], ["GET", "/v1/status"], ["POST", "/v1/quote"], ["POST", "/v1/book"], ["GET", `/v1/book/${hold}`], ["POST", `/v1/book/${hold}/confirm`], ["DELETE", `/v1/book/${hold}`], ["DELETE", "/v1/connect"]] as const;
  for (const [method, target] of targets) {
    const res = await app.handle(new Request(`http://localhost${target}`, { method, headers: auth(t), ...(method === "POST" ? { body: JSON.stringify(STAY) } : {}) }));
    assert.equal(res.status, 401, `${method} ${target}`);
    assert.match((await res.json()).error.message, /signature was refused: missing/);
  }
  assert.equal(app.guesty.calls.length, before, "and Guesty heard of none of them");
  assert.equal((await app.call("GET", `/v1/book/${hold}`, undefined, auth(t))).json.state, "held", "the hold stands");
  assert.equal((await app.call("GET", "/v1/status", undefined, auth(t))).status, 200, "and the token still works for BizPlug");
});

test("REQUIRE_SIGNED_READS=off lets the token alone read, never connect, book or touch a booking", async () => {
  const app = makeApp(fakeGuesty(), { REQUIRE_SIGNED_READS: "off" });
  const t = await app.connect();
  const unsigned = (method: string, target: string, body?: unknown) => app.handle(new Request(`http://localhost${target}`, { method, headers: auth(t), ...(body ? { body: JSON.stringify(body) } : {}) }));
  assert.equal((await unsigned("GET", "/v1/units")).status, 200);
  assert.equal((await unsigned("GET", "/v1/status")).status, 200);
  assert.equal((await unsigned("GET", `/v1/calendar?unit=${UNIT}&from=2027-03-10&to=2027-03-11`)).status, 200);
  const q = await unsigned("POST", "/v1/quote", STAY);
  assert.equal(q.status, 200);
  const jws = (await q.json()).offer.signature.jws;
  const booking = { method: "bizplug_checkout", offer: jws, ...STAY, guest: GUEST };
  assert.equal((await unsigned("POST", "/v1/book", booking)).status, 401);
  assert.equal(app.guesty.to("/reservations-v3").length, 0);
  const hold = (await app.call("POST", "/v1/book", booking, auth(t))).json.id as string;
  assert.equal((await unsigned("GET", `/v1/book/${hold}`)).status, 401);
  assert.equal((await unsigned("POST", `/v1/book/${hold}/confirm`, { payment: { provider: "stripe", reference: "pi_1", amount: 43912, currency: "USD" } })).status, 401);
  assert.equal((await unsigned("DELETE", `/v1/book/${hold}`)).status, 401);
  assert.equal((await unsigned("POST", "/v1/connect", { fields: CLIENT })).status, 401);
  assert.equal((await unsigned("DELETE", "/v1/connect")).status, 401);
  assert.equal(app.guesty.reservations.get([...app.guesty.reservations.keys()][0]), "reserved", "the hold was not touched");
  assert.throws(() => makeApp(fakeGuesty(), { REQUIRE_SIGNED_READS: "of" }), /must be on or off/);
});

test("test signatures work only in test mode, and test mode only on a developer's machine", async () => {
  const env = { ...secrets(), ADAPTER_TEST_MODE: "on" };
  assert.throws(() => loadConfig({ ...env, ADAPTER_BASE_URL: BASE }), /refused/);
  assert.throws(() => loadConfig({ ...env, ADAPTER_BASE_URL: "https://x.example", NODE_ENV: "production" }), /refused/);
  assert.throws(() => loadConfig({ ...env, ADAPTER_BASE_URL: "http://localhost:8787", NODE_ENV: "production" }), /refused/);
  assert.equal(loadConfig({ ...env, ADAPTER_BASE_URL: "http://localhost:8787" }).testMode, true);
  assert.equal(loadConfig({ ...env, ADAPTER_BASE_URL: BASE, ADAPTER_TEST_MODE_FORCE: "on" }).testMode, true);
  const app = makeApp(fakeGuesty(), { ADAPTER_BASE_URL: "http://localhost:8787", ADAPTER_TEST_MODE: "on" });
  assert.equal((await post(app, "test")).status, 200);
  // In test mode a call without any signature says what to send.
  const none = await post(app, null);
  assert.equal(none.status, 401);
  assert.match((await none.json()).error.message, /BizPlug-Signature: test/);
});

test("when BizPlug's keys cannot be read, a signed call answers 503, not 401", async () => {
  const guesty = fakeGuesty();
  const fetch = async (url: string, init: never) => (url.includes("bizplug-keys") ? new Response("down", { status: 500 }) : guesty.fetch(url, init));
  const app = makeApp({ ...guesty, fetch } as never);
  const r = await post(app, bizplugSignature("POST", "/v1/connect", CONNECT));
  assert.equal(r.status, 503);
  assert.equal(guesty.calls.length, 0);
});

// ---------------------------------------------------------------- configuration

test("the configuration refuses what would be unsafe", () => {
  const env = { ADAPTER_BASE_URL: BASE, ...secrets() };
  assert.throws(() => loadConfig({ ...env, ADAPTER_BASE_URL: "http://adapter.example" }), /https/);
  assert.throws(() => loadConfig({ ...env, CONNECTION_SECRET_KEY: "c2hvcnQ=" }), /32 bytes/);
  assert.throws(() => loadConfig({ ...env, ADAPTER_SIGNING_KEY: "" }), /not set/);
  assert.throws(() => loadConfig({ ...env, GUESTY_API_BASE: "http://open-api.guesty.example" }), /GUESTY_API_BASE must be https/);
  assert.throws(() => loadConfig({ ...env, GUESTY_API_BASE: "http://127.0.0.1:9000" }), /GUESTY_API_BASE must be https/);
  assert.throws(() => loadConfig({ ...env, GUESTY_TOKEN_URL: "http://login.guesty.example/token" }), /GUESTY_TOKEN_URL must be https/);
  assert.throws(() => loadConfig({ ...env, GUESTY_API_BASE: "https://user:pw@open-api.guesty.example" }), /must not carry a user name or password/);
  assert.throws(() => loadConfig({ ...env, GUESTY_API_BASE: "open-api.guesty.com" }), /GUESTY_API_BASE is not an address/);
  const cfg = loadConfig(env);
  assert.equal(cfg.listingId, "guesty");
  assert.equal(cfg.name, "bizplug-guesty");
  assert.equal(cfg.tokenPrefix, "gst");
  assert.equal(cfg.guestyApi, "https://open-api.guesty.com");
  assert.equal(cfg.guestyTokenUrl, "https://open-api.guesty.com/oauth2/token");
  assert.equal(cfg.testMode, false);
  assert.equal(cfg.requireSignedReads, true);
  // The token address follows the API's unless it is given itself.
  const moved = loadConfig({ ...env, GUESTY_API_BASE: "https://guesty.proxy.example/" });
  assert.equal(moved.guestyApi, "https://guesty.proxy.example");
  assert.equal(moved.guestyTokenUrl, "https://guesty.proxy.example/oauth2/token");
  assert.equal(loadConfig({ ...env, GUESTY_TOKEN_URL: "https://login.guesty.example/oauth2/token" }).guestyTokenUrl, "https://login.guesty.example/oauth2/token");
  // A stand-in for Guesty on this machine is taken only by an adapter that runs on this machine too.
  assert.equal(loadConfig({ ...env, ADAPTER_BASE_URL: "http://localhost:8787", GUESTY_API_BASE: "http://127.0.0.1:9000" }).guestyApi, "http://127.0.0.1:9000");
});

test("the client secret is sent only to Guesty's token service, and nothing goes anywhere but Guesty", async () => {
  const guesty = fakeGuesty();
  const app = makeApp(guesty);
  const t = await app.connect({ booking_url: "https://book.azul.example/stay" });
  const jws = (await app.call("POST", "/v1/quote", STAY, auth(t))).json.offer.signature.jws;
  const hold = (await app.call("POST", "/v1/book", { method: "bizplug_checkout", offer: jws, ...STAY, guest: GUEST }, auth(t))).json.id as string;
  await app.call("GET", `/v1/book/${hold}`, undefined, auth(t));
  assert.ok(guesty.calls.length >= 6);
  for (const c of guesty.calls) {
    assert.ok(c.url.startsWith("https://open-api.guesty.com/"), c.url);
    if (c.path === "/oauth2/token") continue;
    const sent = `${c.url} ${JSON.stringify(c.body ?? "")}`;
    assert.ok(!sent.includes(CLIENT_SECRET) && !sent.includes(CLIENT_ID), c.path);
    // What is BizPlug's and the business's own stays here: the connection token, the booking page, the booking id.
    assert.ok(!sent.includes(t) && !sent.includes("book.azul.example") && !sent.includes(hold), c.path);
    assert.equal(c.token, "tok-1", c.path);
  }
  assert.equal(guesty.to("/oauth2/token").length, 1);
});

test("changing the secret key: the old one keeps opening what it sealed until it is dropped", async () => {
  const guesty = fakeGuesty();
  const before = secrets();
  const old = makeApp(guesty, before);
  const token = await old.connect({ booking_url: "https://book.azul.example/stay" });
  const offer = (await old.call("POST", "/v1/quote", STAY, auth(token))).json.offer;
  const booking = { method: "bizplug_checkout", offer: offer.signature.jws, ...STAY, guest: GUEST };
  const hold = (await old.call("POST", "/v1/book", booking, auth(token))).json;
  const next = secrets().CONNECTION_SECRET_KEY!;
  // The new key seals, the previous one still opens: no business has to connect again.
  const turning = makeApp(guesty, { ...before, CONNECTION_SECRET_KEY: next, CONNECTION_SECRET_KEY_PREVIOUS: before.CONNECTION_SECRET_KEY }, undefined, { store: old.store, now: old.clock });
  assert.equal((await turning.call("GET", `/v1/calendar?unit=${UNIT}&from=2027-03-10&to=2027-03-11`, undefined, auth(token))).status, 200);
  // Guesty's access token is kept under a name made with the first key, so after the change it is looked for under
  // a new name: each client id asks Guesty for one new token, once. The one under the old name ends by itself.
  assert.equal(guesty.tokenCount(), 2);
  assert.equal(guesty.calls.at(-1)!.token, "tok-2");
  assert.deepEqual(old.watched.kinds(), ["made", "token", "token"]);
  await turning.call("GET", `/v1/calendar?unit=${UNIT}&from=2027-03-10&to=2027-03-11`, undefined, auth(token));
  assert.equal(guesty.tokenCount(), 2);
  // The hold's id, the note that the quote became it, and the booking link all still open.
  assert.equal((await turning.call("GET", `/v1/book/${hold.id}`, undefined, auth(token))).json.state, "held");
  assert.deepEqual((await turning.call("POST", "/v1/book", booking, auth(token))).json, hold);
  assert.equal(guesty.reservations.size, 1);
  assert.equal((await turning.browse(offer.offer.booking.direct_booking_url)).status, 302);
  // A business that connects after the change uses the token kept since the change.
  const fresh = await turning.connect();
  assert.equal(guesty.tokenCount(), 2);
  // Once the old key is dropped, what it sealed is closed for good; what the new key sealed stays open.
  const after = makeApp(guesty, { ...before, CONNECTION_SECRET_KEY: next }, undefined, { store: old.store, now: old.clock });
  assert.equal((await after.call("GET", "/v1/status", undefined, auth(token))).status, 401);
  assert.equal((await after.browse(offer.offer.booking.direct_booking_url)).status, 404);
  assert.equal((await after.call("GET", "/v1/status", undefined, auth(fresh))).status, 200);
  assert.equal(guesty.tokenCount(), 2, "the token kept since the change is still read");
});

test("a failure nobody expected answers 503 without the error's text, and the log names it only", async () => {
  const guesty = fakeGuesty();
  const deployment = secrets();
  const app = makeApp(guesty, deployment);
  const t = await app.connect({ booking_url: "https://book.azul.example/stay" });
  const link = (await app.call("POST", "/v1/quote", STAY, auth(t))).json.offer.offer.booking.direct_booking_url as string;
  // The same deployment on a store that fails, in words that must not reach anyone.
  const down = makeApp(guesty, { ...deployment, REQUIRE_SIGNED_READS: "off" }, undefined, { store: brokenStore(`secret ${CLIENT_SECRET}`) });
  const { lines } = await logged(async () => {
    const page = await down.browse(link);
    assert.equal(page.status, 503);
    assert.ok(!page.text.includes(CLIENT_SECRET));
    const res = await down.handle(new Request("http://localhost/v1/status", { headers: auth(t) }));
    assert.equal(res.status, 503);
    const text = await res.text();
    assert.ok(!text.includes(CLIENT_SECRET) && !text.includes("secret"));
    assert.equal(JSON.parse(text).error.code, "upstream_unavailable");
  });
  assert.deepEqual(lines, ["bizplug-guesty: unexpected error Error"]);
});

// ---------------------------------------------------------------- the HTTP listener

async function withServer(fn: (port: number) => Promise<void>) {
  const app = makeApp();
  const server = createServer(listener(app.handle));
  await new Promise<void>((ok) => server.listen(0, "127.0.0.1", ok));
  try {
    await fn((server.address() as { port: number }).port);
  } finally {
    server.closeAllConnections();
    await new Promise((ok) => server.close(ok));
  }
}
const rawRequest = (port: number, text: string, end = true) =>
  new Promise<string>((resolve) => {
    let out = "";
    const s = tcp(port, "127.0.0.1", () => {
      s.write(text);
      if (!end) setTimeout(() => s.destroy(), 50);
    });
    s.on("data", (d) => (out += d));
    s.on("close", () => resolve(out));
    s.on("error", () => resolve(out));
    setTimeout(() => s.destroy(), 1500);
  });

test("the listener answers every method and never crashes", async () => {
  await withServer(async (port) => {
    const jwks = await fetch(`http://127.0.0.1:${port}/.well-known/jwks.json`);
    assert.equal(jwks.status, 200);
    for (const method of ["TRACE", "PUT", "PATCH", "OPTIONS", "HEAD"]) {
      const answer = await rawRequest(port, `${method} /v1/status HTTP/1.1\r\nHost: x\r\nConnection: close\r\n\r\n`);
      assert.match(answer, /^HTTP\/1\.1 (405|400)/, method);
    }
    // node:http answers CONNECT itself by closing the connection; the server stays up.
    await rawRequest(port, "CONNECT evil.example:443 HTTP/1.1\r\nHost: x\r\n\r\n");
    // An upload that stops halfway.
    await rawRequest(port, "POST /v1/quote HTTP/1.1\r\nHost: x\r\nContent-Length: 1000\r\n\r\n{\"unit\":", false);
    // A body over the limit.
    const big = await fetch(`http://127.0.0.1:${port}/v1/quote`, { method: "POST", body: "x".repeat(1024 * 1024 + 10) }).catch(() => null);
    assert.ok(big === null || big.status === 413);
    // A GET with a body, a path that is not a path.
    assert.match(await rawRequest(port, "GET /v1/status HTTP/1.1\r\nHost: x\r\nContent-Length: 2\r\nConnection: close\r\n\r\n{}"), /^HTTP\/1\.1 401/);
    assert.match(await rawRequest(port, "GET //evil.example/x HTTP/1.1\r\nHost: x\r\nConnection: close\r\n\r\n"), /^HTTP\/1\.1 (400|404)/);
    assert.equal((await fetch(`http://127.0.0.1:${port}/.well-known/jwks.json`)).status, 200, "still serving");
  });
});

// ---------------------------------------------------------------- what is read from Guesty

test("money: Guesty's decimal amounts become minor units by the currency's own decimals, and back", () => {
  assert.equal(toMinor(116.4, "USD"), 11640);
  assert.equal(toMinor(0.1 + 0.2, "EUR"), 30);
  assert.equal(toMinor(15000, "JPY"), 15000);
  assert.equal(toMinor(12.345, "KWD"), 12345);
  assert.equal(fromMinor(43912, "USD"), 439.12);
  assert.equal(fromMinor(15000, "JPY"), 15000);
  assert.equal(fromMinor(12345, "KWD"), 12.345);
  // A code no currency has is read with two decimals, and never makes a price: priceOf refuses it first.
  assert.equal(decimals("XXXX"), 2);
  assert.equal(priceOf({ currency: "usd", invoiceItems: [{ amount: 1 }] }, []), null);
  assert.equal(priceOf({ currency: "XXXX", invoiceItems: [{ amount: 1 }] }, []), null);
  assert.equal(priceOf({ invoiceItems: [{ amount: 1 }] }, []), null);
  assert.equal(priceOf(undefined, []), null);
});

test("a price is the sum of Guesty's invoice lines, and its labels are plain text", () => {
  const p = priceOf({ currency: "USD", invoiceItems: [{ normalType: "AF", title: "Accommodation fare", amount: 349.2 }, { title: "<b>Cleaning</b>   fee", amount: 50 }, { type: "TAX", amount: 39.92 }, { title: "<i></i>", amount: 1 }] }, [{ date: "2027-03-12T00:00:00.000Z", price: 116.4 }]);
  assert.deepEqual(p, {
    currency: "USD",
    total: 44012,
    adjustments: [
      { label: "Cleaning fee", amount: 5000 },
      { label: "TAX", amount: 3992 },
      { label: "Fee", amount: 100 },
    ],
    breakdown: [{ date: "2027-03-12", nightly_rate: 11640 }],
  });
  // Without lines: the subtotal and the taxes.
  assert.equal(priceOf({ currency: "USD", subTotalPrice: 399.2, totalTaxes: 39.92 }, [])!.total, 43912);
  assert.equal(priceOf({ currency: "USD" }, []), null);
});

test("a 401 is a token problem only when Guesty's words say so", () => {
  for (const body of [{ message: "Unauthorized" }, { error: "invalid_token" }, { message: "jwt expired" }, null, ""]) assert.equal(isTokenError(body), true, JSON.stringify(body));
  for (const body of [{ message: "Listing calendar is blocked for these nights" }, { message: "Unauthorized: minimum nights not met" }, { message: "Forbidden" }, { error: { code: "QUOTE_EXPIRED" } }]) assert.equal(isTokenError(body), false, JSON.stringify(body));
});

test("a booking page's host must be written out, and the stay is filled in or added", () => {
  assert.equal(bookingHost("https://book.azul.example/stay?x={unit}"), "book.azul.example");
  assert.equal(bookingHost("  https://Book.Azul.Example  "), "book.azul.example");
  for (const bad of ["http://book.azul.example", "https://{unit}.example", "https://a@book.azul.example", "https://book.azul.example:444", "https://book.azul.example\\@evil.example", "//book.azul.example", "book.azul.example", ""]) assert.equal(bookingHost(bad), null, bad);
  const stay = { unit: "a/b c", check_in: "2027-03-12", check_out: "2027-03-15", adults: 2, children: 1 };
  assert.equal(bookingPage("https://book.azul.example/{unit}?in={check_in}&out={check_out}&a={adults}&c={children}&g={guests}", stay), "https://book.azul.example/a%2Fb%20c?in=2027-03-12&out=2027-03-15&a=2&c=1&g=3");
  // No placeholders: the stay is added, and what the page already says is left alone.
  assert.equal(bookingPage("https://book.azul.example/stay?guests=9&lang=pt", { ...stay, unit: UNIT }), `https://book.azul.example/stay?guests=9&lang=pt&unit=${UNIT}&check_in=2027-03-12&check_out=2027-03-15&adults=2&children=1`);
});

test("text from Guesty is passed on as plain text, and only https photos", async () => {
  const listing = { ...fixture("listings.json").results[0], title: "<b>Villa</b> <script>alert(1)</script>Azul", publicDescription: { summary: "Line one\n\n<br/>line   two" }, pictures: [{ original: "javascript:alert(1)" }, { original: "http://insecure.example/x.jpg" }], amenities: ["<i>Pool</i>", "", 7] };
  const app = makeApp(fakeGuesty({ on: (c) => (c.path === "/v1/listings" ? Response.json({ results: [listing] }) : undefined) }));
  const t = await app.connect();
  const u = (await app.call("GET", "/v1/units", undefined, auth(t))).json.units[0];
  assert.equal(u.name, "Villa alert(1) Azul");
  assert.equal(u.description, "Line one line two");
  assert.equal(u.photos, undefined);
  assert.deepEqual(u.amenities, ["Pool"]);
  const q = await app.call("POST", "/v1/quote", STAY, auth(t));
  assert.equal(q.json.offer.offer.property.name, "Villa alert(1) Azul");
});
