/** The guards around the adapter: BizPlug's signature, the HTTP listener, the configuration, money and dates. */
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { connect as tcp } from "node:net";
import { test } from "node:test";
import { listener, type Kv } from "../../kit/src/index.ts";
import { loadConfig } from "../src/config.ts";
import { codeName } from "../src/lodgify.ts";
import { alternatives, bookingHost, dayNo, daysOf, nightsOf, ratesOf, readQuote } from "../src/mapping.ts";
import { priceable, toContractMinor } from "../src/money.ts";
import { auth, BASE, bizplugSignature, fakeLodgify, KEY, makeApp, NOW, QUOTE, secrets, STAY } from "./helpers.ts";

const CONNECT = JSON.stringify({ fields: { api_key: KEY } });
const post = (app: ReturnType<typeof makeApp>, signature: string | null, body = CONNECT) =>
  app.handle(new Request("http://localhost/v1/connect", { method: "POST", headers: signature === null ? {} : { "bizplug-signature": signature }, body }));

// ---------------------------------------------------------------- BizPlug's signature

test("a signed call is accepted once", async () => {
  const app = makeApp();
  const sig = bizplugSignature("POST", "/v1/connect", CONNECT);
  assert.equal((await post(app, sig)).status, 200);
  const again = await post(app, sig);
  assert.equal(again.status, 401);
  assert.match((await again.json()).error.message, /replayed/);
});

test("a signature for anything else is refused", async () => {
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
  await refused(bizplugSignature("POST", "/v1/connect", CONNECT, { listing: "hospitable" }), "listing");
  await refused(bizplugSignature("GET", "/v1/connect", CONNECT), "htm");
  await refused(bizplugSignature("POST", "/v1/book", CONNECT), "htu");
  await refused(bizplugSignature("POST", "/v1/connect", "{}"), "body_sha256");
  await refused(bizplugSignature("POST", "/v1/connect", CONNECT, {}, NOW - 5 * 60_000), "expired");
  await refused(bizplugSignature("POST", "/v1/connect", CONNECT, {}, NOW + 5 * 60_000), "iat");
  await refused(bizplugSignature("POST", "/v1/connect", CONNECT, { exp: Math.floor(NOW / 1000) + 3600 }), "lifetime");
  await refused(bizplugSignature("POST", "/v1/connect", CONNECT, { exp: undefined }), "expired");
  await refused(bizplugSignature("POST", "/v1/connect", CONNECT, { jti: "x" }), "jti");
});

test("the audience may be written with a closing slash", async () => {
  const app = makeApp();
  assert.equal((await post(app, bizplugSignature("POST", "/v1/connect", CONNECT, { aud: `${BASE}/` }))).status, 200);
});

test("every call needs BizPlug's signature: a connection token alone opens nothing", async () => {
  const app = makeApp();
  const t = await app.connect();
  const path = "/v1/calendar?unit=501-901&from=2027-03-10&to=2027-03-11";
  const ok = await app.handle(new Request(`http://localhost${path}`, { headers: { ...auth(t), "bizplug-signature": bizplugSignature("GET", path) } }));
  assert.equal(ok.status, 200);
  // The query is part of what is signed.
  const moved = await app.handle(new Request(`http://localhost${path.replace("03-11", "03-12")}`, { headers: { ...auth(t), "bizplug-signature": bizplugSignature("GET", path) } }));
  assert.equal(moved.status, 401);
  // Whoever holds only the token (a leaked log, a stolen backup of BizPlug's) reads nothing and books nothing.
  for (const [method, target] of [["GET", path], ["GET", "/v1/units"], ["GET", "/v1/status"], ["POST", "/v1/quote"], ["POST", "/v1/book"], ["DELETE", "/v1/connect"]] as const) {
    const res = await app.handle(new Request(`http://localhost${target}`, { method, headers: auth(t), ...(method === "POST" ? { body: JSON.stringify(STAY) } : {}) }));
    assert.equal(res.status, 401, `${method} ${target}`);
    assert.match((await res.json()).error.message, /signature was refused: missing/);
  }
  assert.equal((await app.call("GET", "/v1/status", undefined, auth(t))).status, 200, "and the token still works for BizPlug");
});

test("REQUIRE_SIGNED_READS=off lets the token alone read, never connect or book", async () => {
  const app = makeApp(fakeLodgify(), { REQUIRE_SIGNED_READS: "off" });
  const t = await app.connect();
  const unsigned = (method: string, target: string, body?: unknown) => app.handle(new Request(`http://localhost${target}`, { method, headers: auth(t), ...(body ? { body: JSON.stringify(body) } : {}) }));
  assert.equal((await unsigned("GET", "/v1/units")).status, 200);
  const q = await unsigned("POST", "/v1/quote", STAY);
  assert.equal(q.status, 200);
  const jws = (await q.json()).offer.signature.jws;
  assert.equal((await unsigned("POST", "/v1/book", { method: "host_confirms", offer: jws, ...STAY, guest: { name: "Ana", email: "ana@example.com" } })).status, 401);
  assert.equal((await unsigned("POST", "/v1/connect", { fields: { api_key: KEY } })).status, 401);
  assert.equal((await unsigned("DELETE", "/v1/connect")).status, 401);
  assert.throws(() => makeApp(fakeLodgify(), { REQUIRE_SIGNED_READS: "of" }), /must be on or off/);
});

test("test signatures work only in test mode, and test mode only on a developer's machine", async () => {
  const env = { ...secrets(), ADAPTER_TEST_MODE: "on" };
  assert.throws(() => loadConfig({ ...env, ADAPTER_BASE_URL: BASE }), /refused/);
  assert.throws(() => loadConfig({ ...env, ADAPTER_BASE_URL: "http://localhost:8787", NODE_ENV: "production" }), /refused/);
  assert.equal(loadConfig({ ...env, ADAPTER_BASE_URL: "http://localhost:8787" }).testMode, true);
  assert.equal(loadConfig({ ...env, ADAPTER_BASE_URL: BASE, ADAPTER_TEST_MODE_FORCE: "on" }).testMode, true);
  const app = makeApp(fakeLodgify(), { ADAPTER_BASE_URL: "http://localhost:8787", ADAPTER_TEST_MODE: "on" });
  assert.equal((await post(app, "test")).status, 200);
  // In test mode a call without any signature says what to send.
  const none = await post(app, null);
  assert.equal(none.status, 401);
  assert.match((await none.json()).error.message, /BizPlug-Signature: test/);
});

test("when BizPlug's keys cannot be read, a signed call answers 503, not 401", async () => {
  const lodgify = fakeLodgify();
  const fetch = async (url: string, init: never) => (url.includes("bizplug-keys") ? new Response("down", { status: 500 }) : lodgify.fetch(url, init));
  const app = makeApp({ ...lodgify, fetch } as never);
  const r = await post(app, bizplugSignature("POST", "/v1/connect", CONNECT));
  assert.equal(r.status, 503);
});

// ---------------------------------------------------------------- configuration

test("the configuration refuses what would be unsafe", () => {
  const env = { ADAPTER_BASE_URL: BASE, ...secrets() };
  assert.throws(() => loadConfig({ ...env, ADAPTER_BASE_URL: "http://adapter.example" }), /https/);
  assert.throws(() => loadConfig({ ...env, CONNECTION_SECRET_KEY: "c2hvcnQ=" }), /32 bytes/);
  assert.throws(() => loadConfig({ ...env, ADAPTER_SIGNING_KEY: "" }), /not set/);
  assert.throws(() => loadConfig({ ...env, LODGIFY_API_BASE: "http://api.lodgify.example" }), /https/);
  const cfg = loadConfig(env);
  assert.equal(cfg.listingId, "lodgify");
  assert.equal(cfg.lodgifyApi, "https://api.lodgify.com");
  assert.equal(cfg.testMode, false);
  assert.equal(cfg.requireSignedReads, true);
});

test("the API key travels only sealed inside the token, and is sent only to Lodgify", async () => {
  const lodgify = fakeLodgify();
  const app = makeApp(lodgify);
  const t = await app.connect();
  await app.call("POST", "/v1/quote", STAY, auth(t));
  // Not in the store, in any form: there is no record of the connection at all.
  assert.deepEqual(app.watched.keys(), []);
  assert.ok(!app.watched.text().includes(KEY) && !app.watched.text().includes(t));
  // Not readable in the token, as text or as base64.
  assert.ok(!t.includes(KEY) && !t.includes(Buffer.from(KEY).toString("base64url")) && !Buffer.from(t.slice(4), "base64url").includes(KEY));
  for (const c of lodgify.calls) assert.ok(c.url.startsWith("https://api.lodgify.com/"), c.url);
  for (const c of lodgify.calls) assert.ok(!c.url.includes(KEY));
});

test("changing the secret key: the old one keeps opening what it sealed until it is dropped", async () => {
  const lodgify = fakeLodgify();
  const before = secrets();
  const old = makeApp(lodgify, before);
  const token = await old.connect();
  const next = secrets().CONNECTION_SECRET_KEY!;
  // The new key seals, the previous one still opens: no business has to connect again.
  const turning = makeApp(lodgify, { ...before, CONNECTION_SECRET_KEY: next, CONNECTION_SECRET_KEY_PREVIOUS: before.CONNECTION_SECRET_KEY });
  assert.equal((await turning.call("GET", "/v1/status", undefined, auth(token))).status, 200);
  const fresh = await turning.connect();
  // Once the old key is dropped, what it sealed is closed for good; what the new key sealed stays open.
  const after = makeApp(lodgify, { ...before, CONNECTION_SECRET_KEY: next });
  assert.equal((await after.call("GET", "/v1/status", undefined, auth(token))).status, 401);
  assert.equal((await after.call("GET", "/v1/status", undefined, auth(fresh))).status, 200);
});

test("a failure nobody expected answers 503 without the error's text", async () => {
  const lodgify = fakeLodgify();
  const deployment = secrets();
  const app = makeApp(lodgify, deployment);
  const t = await app.connect({ booking_url: "https://casa.example/book" });
  const link = (await app.call("POST", "/v1/quote", STAY, auth(t))).json.offer.offer.booking.direct_booking_url as string;
  // The same deployment on a store that fails, in words that must not reach anyone.
  const broken: Kv = { durable: true, kind: "broken", get: async () => Promise.reject(new Error(`secret ${KEY}`)), set: async () => Promise.reject(new Error(`secret ${KEY}`)), add: async () => Promise.reject(new Error(`secret ${KEY}`)), delete: async () => undefined };
  const down = makeApp(lodgify, { ...deployment, REQUIRE_SIGNED_READS: "off" }, undefined, { store: broken });
  const page = await down.browse(link);
  assert.equal(page.status, 503);
  assert.ok(!page.text.includes(KEY));
  const res = await down.handle(new Request("http://localhost/v1/status", { headers: auth(t) }));
  assert.equal(res.status, 503);
  const text = await res.text();
  assert.ok(!text.includes(KEY) && !text.includes("secret"));
  assert.equal(JSON.parse(text).error.code, "upstream_unavailable");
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

// ---------------------------------------------------------------- money and dates

test("decimal amounts become minor units only when that is exact and the currency is safe", () => {
  assert.equal(toContractMinor(293.05, "EUR"), 29305);
  assert.equal(toContractMinor(0.1 + 0.2, "EUR"), 30);
  assert.equal(toContractMinor(1234567.89, "USD"), 123456789);
  assert.equal(toContractMinor(15000, "JPY"), 15000);
  assert.equal(toContractMinor(12.345, "KWD"), 12345);
  assert.equal(toContractMinor(293.055, "EUR"), null);
  assert.equal(toContractMinor(15000.5, "JPY"), null);
  assert.equal(toContractMinor("293.05", "EUR"), null);
  assert.equal(toContractMinor(Number.NaN, "EUR"), null);
  assert.equal(toContractMinor(Number.POSITIVE_INFINITY, "EUR"), null);
  assert.equal(toContractMinor(1e15, "EUR"), null);
  assert.equal(toContractMinor(100, "HUF"), null);
  assert.equal(toContractMinor(100, "eur"), null);
  assert.equal(priceable("EUR"), true);
  for (const c of ["HUF", "COP", "IDR", "PKR", "RSD", "CLF", "XXXX", ""]) assert.equal(priceable(c), false, c);
});

test("impossible dates are not dates", () => {
  assert.ok(Number.isNaN(dayNo("2027-02-30")));
  assert.ok(Number.isNaN(dayNo("2027-13-01")));
  assert.ok(Number.isNaN(dayNo("2027-3-1")));
  assert.equal(dayNo("2028-02-29") - dayNo("2028-02-28"), 1);
});

test("availability periods: free, certainly taken, the day that cannot be told, and what cannot be read", () => {
  const from = dayNo("2027-03-01");
  const to = dayNo("2027-03-20");
  const days = daysOf(
    [
      { period_start: "2027-03-01T00:00:00", period_end: "2027-03-03T00:00:00", is_available: true },
      { period_start: "2027-03-04", period_end: "2027-03-06", is_available: false },
      { period_start: "2027-03-07T00:00:00Z", period_end: "2027-03-08T00:00:00Z", is_available: true },
      // A free period whose dates cannot be read covers nothing.
      { period_start: "soon", period_end: "2027-03-20", is_available: true },
      // `is_available` must be a boolean: anything else is not read as closed, it is not read at all.
      { period_start: "2027-03-09", period_end: "2027-03-09", is_available: "true" },
      { period_start: "2027-03-10", period_end: "2027-03-10", available: 1 },
      { period_start: "2027-03-11", period_end: "2027-03-11", is_available: 1 },
      { period_start: "2027-03-12", period_end: "2027-03-12", isAvailable: true } as never,
    ],
    from,
    to,
  );
  const at = (d: string) => days.get(dayNo(d));
  assert.deepEqual(["2027-03-03", "2027-03-04", "2027-03-05", "2027-03-06", "2027-03-07", "2027-03-09", "2027-03-10", "2027-03-11", "2027-03-12", "2027-03-13"].map(at), ["free", "taken", "taken", "edge", "free", "unknown", "unknown", "unknown", "unknown", undefined]);
  assert.equal(nightsOf(days, "2027-03-01", "2027-03-04"), "free");
  assert.equal(nightsOf(days, "2027-03-03", "2027-03-05"), "taken");
  assert.equal(nightsOf(days, "2027-03-06", "2027-03-08"), "edge");
  assert.equal(nightsOf(days, "2027-03-08", "2027-03-10"), "unknown");
  assert.equal(nightsOf(days, "2027-03-13", "2027-03-14"), "unknown");
  // A day in a free period and in a closed one is not free.
  const both = daysOf([{ period_start: "2027-03-01", period_end: "2027-03-05", is_available: true }, { period_start: "2027-03-02", period_end: "2027-03-03", is_available: false }], from, to);
  assert.deepEqual([both.get(dayNo("2027-03-02")), both.get(dayNo("2027-03-03")), both.get(dayNo("2027-03-04"))], ["taken", "edge", "free"]);
  // A closed period whose dates cannot be read, or longer than three years, makes what it may cover unknown.
  const lost = daysOf([{ period_start: "2027-03-01", period_end: "2027-03-20", is_available: true }, { period_start: "2027-03-12", period_end: "2027-03-10", is_available: false }], from, to);
  assert.equal(lost.get(dayNo("2027-03-05")), "unknown");
  const long = daysOf([{ period_start: "2027-03-01", period_end: "2027-03-20", is_available: true }, { period_start: "2025-01-01", period_end: "2029-01-01", is_available: false }], from, to);
  assert.equal(long.get(dayNo("2027-03-05")), "unknown");
  assert.equal(long.size, 20, "only the days asked for are kept");
  // A long free period is simply free.
  assert.equal(daysOf([{ period_start: "2020-01-01", period_end: "2035-01-01", is_available: true }], from, to).get(from), "free");
});

test("alternatives never start before today, never use a day that was not read, and respect the shortest stay", () => {
  const days = daysOf([{ period_start: "2027-03-01", period_end: "2027-03-05", is_available: true }, { period_start: "2027-03-06", period_end: "2027-03-09", is_available: false }], dayNo("2027-03-01"), dayNo("2027-03-20"));
  const none = ratesOf([]);
  assert.deepEqual(alternatives(days, none, "2027-03-06", "2027-03-08", dayNo("2027-03-03")), [{ check_in: "2027-03-03", check_out: "2027-03-05" }, { check_in: "2027-03-04", check_out: "2027-03-06" }]);
  const three = ratesOf([{ date: null, is_default: true, prices: [{ min_stay: 3, price_per_day: 1 }] }]);
  assert.deepEqual(alternatives(days, three, "2027-03-06", "2027-03-08", dayNo("2027-03-01")), []);
});

test("Lodgify's error codes are read by number or by name, and nothing else", () => {
  assert.equal(codeName(902), "MinStayRequired");
  assert.equal(codeName("911"), "PropertyNotAvailable");
  assert.equal(codeName("MaxStayExceeded"), "MaxStayExceeded");
  for (const v of [null, undefined, 123, "", "a b", {}, [], true, "<script>"]) assert.equal(codeName(v), null);
});

test("a quote is read only in its documented form", () => {
  assert.equal(readQuote([QUOTE]).kind, "quote");
  assert.equal(readQuote([]).kind, "unreadable");
  assert.equal(readQuote([QUOTE, null]).kind, "unreadable");
  assert.deepEqual(readQuote([{ ...QUOTE, warnings: [{ type: "PropertyNotAvailable" }] }]), { kind: "refused", reason: "dates_unavailable" });
  // One plan refused by Lodgify and one with another warning: not every plan says "cannot be booked".
  assert.equal(readQuote([{ ...QUOTE, warnings: [{ type: 911 }] }, { ...QUOTE, warnings: [{ type: "NoRateDefined" }] }]).kind, "unreadable");
  // A fee of zero is not a line.
  const r = readQuote([{ ...QUOTE, fees: [{ name: "Free parking", value: 0 }, { type: "Cleaning", value: 40 }] }]);
  assert.deepEqual(r.kind === "quote" && r.quote.adjustments, [{ label: "Cleaning", amount: 4000 }, { label: "Taxes", amount: 1205 }]);
  // HTML in a fee's name is taken out.
  const h = readQuote([{ ...QUOTE, fees: [{ name: "<img src=x onerror=1>Cleaning", value: 40 }] }]);
  assert.deepEqual(h.kind === "quote" && h.quote.adjustments[0], { label: "Cleaning", amount: 4000 });
  assert.equal(readQuote([{ ...QUOTE, currency: "HUF" }]).kind, "unreadable");
});

test("a booking page's host must be written out", () => {
  assert.equal(bookingHost("https://casa.example/book?x={unit}"), "casa.example");
  assert.equal(bookingHost("  https://Casa.Example  "), "casa.example");
  for (const bad of ["http://casa.example", "https://{unit}.example", "https://a@casa.example", "https://casa.example:444", "https://localhost/x", "https://casa%2eexample/x", "https://casa.example\\@evil.example", "https://casa.example/a b", "https://casa.example/\tbook", "//casa.example", ""]) assert.equal(bookingHost(bad), null, bad);
});

test("text from Lodgify is passed on as plain text", async () => {
  const properties = [{ id: 501, name: "<b>Casa</b> <script>alert(1)</script>Azul", description: "Line one\n\n<br/>line   two", is_active: true, currency_code: "EUR", image_url: "javascript:alert(1)" }];
  const app = makeApp(fakeLodgify({ properties }));
  const t = await app.connect();
  const u = (await app.call("GET", "/v1/units", undefined, auth(t))).json.units[0];
  assert.equal(u.name, "Casa alert(1) Azul");
  assert.equal(u.description, "Line one line two");
  assert.equal(u.photos, undefined);
  const q = await app.call("POST", "/v1/quote", STAY, auth(t));
  assert.equal(q.json.offer.offer.property.name, "Casa alert(1) Azul");
});
