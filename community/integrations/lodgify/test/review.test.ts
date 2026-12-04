/**
 * One test per defect an independent review reproduced. The numbers are the review's. Where the defect was in how
 * connections, quotes and bookings were stored, the test now says what holds with nothing stored.
 */
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { connect as tcp } from "node:net";
import { test } from "node:test";
import { KEYS_MAX_AGE_MS, listener, type Kv } from "../../kit/src/index.ts";
import { priceable } from "../src/money.ts";
import { auth, bizplugSignature, fakeLodgify, KEY, lodgifyError, makeApp, PROPERTIES, QUOTE, secrets, STAY, UNIT, type Period } from "./helpers.ts";

const free = (from: string, to: string): Period => ({ period_start: from, period_end: to, is_available: true, available: 1 });
const GUEST = { name: "Ana Silva", email: "ana@example.com" };
const ONE_NIGHT = { ...STAY, check_out: "2027-03-13" };
const quoteOf = async (app: ReturnType<typeof makeApp>, stay: Record<string, unknown> = STAY) => (await app.call("POST", "/v1/quote", stay, auth(await app.connect()))).json;
async function quoted(app: ReturnType<typeof makeApp>) {
  const token = await app.connect();
  const q = await app.call("POST", "/v1/quote", STAY, auth(token));
  assert.equal(q.json.state, "quoteable");
  return { token, jws: q.json.offer.signature.jws as string, offerId: q.json.offer.offer.offer_id as string };
}
const bookBody = (jws: string) => ({ method: "host_confirms", offer: jws, ...STAY, guest: GUEST });
const posts = (l: ReturnType<typeof fakeLodgify>) => l.calls.filter((c) => c.method === "POST" && c.path === "/v1/reservation/enquiry").length;

// ---------------------------------------------------------------- signing wrong answers

test("1. rates that fail or cannot be read never give a signed quote", async () => {
  for (const answer of [() => lodgifyError(500, 666), () => lodgifyError(400, 940), () => new Response("<html>", { status: 200 }), () => new Response("{}", { status: 200 }), () => { throw new Error("timeout"); }]) {
    // The default rate asks for two nights; Lodgify's quote prices one night anyway.
    const app = makeApp(fakeLodgify({ on: (c) => (c.path === "/v1/rates/calendar" ? answer() : undefined) }));
    const r = await quoteOf(app, ONE_NIGHT);
    assert.equal(r.state, "unknown");
    assert.equal(r.offer, undefined);
    assert.match(r.reason, /rates could not be read/);
  }
  // Rates that were read and list no tier at all are no better.
  const empty = await quoteOf(makeApp(fakeLodgify({ rates: [] })));
  assert.equal(empty.state, "unknown");
  assert.match(empty.reason, /no rate for the day of arrival/);
});

test("2. a dated rate without prices does not hide the default minimum stay", async () => {
  for (const prices of [[], null, undefined]) {
    const rates = [{ date: null, is_default: true, prices: [{ min_stay: 2, max_stay: 30, price_per_day: 120.5 }] }, { date: "2027-03-12", is_default: false, prices }];
    const app = makeApp(fakeLodgify({ rates }));
    const token = await app.connect();
    const r = (await app.call("POST", "/v1/quote", ONE_NIGHT, auth(token))).json;
    assert.equal(r.state, "unknown", JSON.stringify(prices));
    assert.match(r.reason, /shorter than the shortest stay/);
    const cal = await app.call("GET", `/v1/calendar?unit=${UNIT}&from=2027-03-12&to=2027-03-12`, undefined, auth(token));
    assert.deepEqual(cal.json.days, [{ date: "2027-03-12", available: true, price: 12050, min_nights: 2 }]);
  }
});

test("3. a period whose is_available is not a boolean is not read as closed", async () => {
  for (const odd of [{ available: 1 }, { is_available: "true" }, { is_available: 1 }, { isAvailable: true }, { is_available: null }]) {
    const app = makeApp(fakeLodgify({ periods: (from, to) => [{ period_start: from, period_end: to, ...odd }] }));
    const token = await app.connect();
    const r = (await app.call("POST", "/v1/quote", STAY, auth(token))).json;
    assert.equal(r.state, "unknown", JSON.stringify(odd));
    assert.equal(r.offer, undefined);
    const cal = await app.call("GET", `/v1/calendar?unit=${UNIT}&from=2027-03-12&to=2027-03-12`, undefined, auth(token));
    assert.equal(cal.json.days[0].available, false);
  }
});

test("5. a rental without a currency is never offered or quoted, and only real currencies are priced", async () => {
  for (const c of ["XXX", "XAU", "XTS", "ZZZ", "BTC", "HUF", "eur", ""]) assert.equal(priceable(c), false, c);
  for (const c of ["EUR", "USD", "JPY", "XOF", "KWD"]) assert.equal(priceable(c), true, c);
  // No currency on the property: it cannot connect, so nothing of it is quoted in whatever a quote names.
  for (const currency_code of [undefined, null, "ZZZ", "XAU"]) {
    const properties = [{ ...PROPERTIES[0], currency_code }];
    const app = makeApp(fakeLodgify({ properties, quote: [{ ...QUOTE, currency: "USD" }] }));
    const r = await app.call("POST", "/v1/connect", { fields: { api_key: KEY } });
    assert.equal(r.status, 400, String(currency_code));
  }
  // The currency goes away after connecting: the unit is not offered any more, and a quote for it is refused.
  const properties = [{ ...PROPERTIES[0] }] as { currency_code?: string }[];
  const app = makeApp(fakeLodgify({ properties, quote: [{ ...QUOTE, currency: "USD" }] }));
  const token = await app.connect();
  await app.call("GET", "/v1/status", undefined, auth(token));
  delete properties[0].currency_code;
  app.advance(61 * 60_000);
  assert.equal((await app.call("POST", "/v1/quote", STAY, auth(token))).status, 404);
  assert.deepEqual((await app.call("GET", "/v1/status", undefined, auth(token))).json.ok, false);
});

test("6. a closed period too long to believe makes its days unknown, not free", async () => {
  const periods = (from: string, to: string): Period[] => [free(from, to), { period_start: "2025-01-01T00:00:00", period_end: "2029-01-01T00:00:00", is_available: false }];
  const r = await quoteOf(makeApp(fakeLodgify({ periods })));
  assert.equal(r.state, "unknown");
  assert.equal(r.offer, undefined);
  const unreadable = (from: string, to: string) => [free(from, to), { period_start: "2027-03-13", period_end: "2027-03-01", is_available: false }];
  assert.equal((await quoteOf(makeApp(fakeLodgify({ periods: unreadable })))).state, "unknown");
});

// ---------------------------------------------------------------- booking

test("7. a refused key or a rate limit on the enquiry gives the quote back at once", async () => {
  for (const answer of [() => lodgifyError(401, 999), () => new Response("slow down", { status: 429 })]) {
    let refuse = true;
    const lodgify = fakeLodgify({ on: (c) => (refuse && c.method === "POST" && c.path === "/v1/reservation/enquiry" ? answer() : undefined) });
    const app = makeApp(lodgify);
    const { token, jws } = await quoted(app);
    const first = await app.call("POST", "/v1/book", bookBody(jws), auth(token));
    assert.ok(first.status === 401 || first.status === 503);
    refuse = false;
    assert.equal((await app.call("POST", "/v1/book", bookBody(jws), auth(token))).json.state, "requested");
    assert.equal(posts(lodgify), 2);
  }
});

test("8. when the store cannot record that the enquiry was made, it is not made twice and its id is not lost", async () => {
  const lodgify = fakeLodgify();
  let failing = false;
  const app = makeApp(lodgify);
  const inner = app.store;
  const flaky: Kv = { ...inner, set: (k, v, ttl) => (failing && !k.includes("jti:") ? Promise.reject(new Error("store down")) : inner.set(k, v, ttl)) };
  // The same deployment on a store whose writes start failing right after the enquiry was claimed.
  const deployment = secrets();
  const a = makeApp(lodgify, deployment, undefined, { store: flaky });
  const { token, jws } = await quoted(a);
  failing = true;
  const first = await a.call("POST", "/v1/book", bookBody(jws), auth(token));
  // BizPlug is told the request's id, and the id alone answers for the request: no record is needed.
  assert.equal(first.json.state, "requested");
  assert.deepEqual((await a.call("GET", `/v1/book/${first.json.id}`, undefined, auth(token))).json, { state: "requested", id: first.json.id });
  // The quote stays claimed, on every instance: asked again within its ten minutes, it makes no second enquiry.
  failing = false;
  a.advance(5 * 60_000);
  const b = makeApp(lodgify, deployment, undefined, { store: flaky, now: a.clock });
  for (const instance of [a, b]) assert.equal((await instance.call("POST", "/v1/book", bookBody(jws), auth(token))).status, 503);
  assert.equal(posts(lodgify), 1);
});

test("9. the enquiry gets a longer timeout than a read", async () => {
  const seen: Record<string, AbortSignal | undefined> = {};
  const lodgify = fakeLodgify();
  const fetch = (url: string, init: { method: string; signal?: AbortSignal }) => {
    if (url.includes("api.lodgify.com")) seen[`${init.method} ${new URL(url).pathname}`] = init.signal;
    return lodgify.fetch(url, init as never);
  };
  const app = makeApp({ ...lodgify, fetch } as never);
  const { token, jws } = await quoted(app);
  const real = AbortSignal.timeout;
  const asked: number[] = [];
  AbortSignal.timeout = (ms: number) => (asked.push(ms), real.call(AbortSignal, ms));
  try {
    await app.call("POST", "/v1/book", bookBody(jws), auth(token));
  } finally {
    AbortSignal.timeout = real;
  }
  // The availability check, then the enquiry.
  assert.deepEqual(asked, [3_500, 12_000]);
  assert.ok(asked.reduce((a, b) => a + b, 0) < 18_000, "under the 18 seconds the adapter gives itself, and the 20 BizPlug waits");
  assert.ok(seen["POST /v1/reservation/enquiry"]);
});

test("10. two businesses whose Lodgify accounts use the same enquiry number do not see each other's request", async () => {
  // Two adapters' worth of Lodgify accounts on one store: both answer enquiry id 7001.
  const app = makeApp(fakeLodgify({ on: (c) => (c.method === "POST" && c.path === "/v1/reservation/enquiry" ? new Response("7001", { status: 201 }) : undefined), enquiries: { 7001: { status: "Open" } } }));
  const a = await quoted(app);
  const b = await quoted(app);
  const ra = (await app.call("POST", "/v1/book", bookBody(a.jws), auth(a.token))).json;
  const rb = (await app.call("POST", "/v1/book", bookBody(b.jws), auth(b.token))).json;
  assert.notEqual(ra.id, rb.id);
  assert.equal((await app.call("GET", `/v1/book/${ra.id}`, undefined, auth(a.token))).status, 200);
  assert.equal((await app.call("GET", `/v1/book/${rb.id}`, undefined, auth(b.token))).status, 200);
  assert.equal((await app.call("GET", `/v1/book/${ra.id}`, undefined, auth(b.token))).status, 404);
  assert.equal((await app.call("GET", `/v1/book/${rb.id}`, undefined, auth(a.token))).status, 404);
});

test("11. an enquiry or a booking in the trash is not requested or confirmed", async () => {
  const lodgify = fakeLodgify();
  const app = makeApp(lodgify);
  const { token, jws } = await quoted(app);
  const { id } = (await app.call("POST", "/v1/book", bookBody(jws), auth(token))).json;
  const state = async () => (await app.call("GET", `/v1/book/${id}`, undefined, auth(token))).json.state;
  lodgify.enquiries[7001] = { status: "Open", is_deleted: true };
  assert.equal(await state(), "declined");
  lodgify.enquiries[7001] = { status: "Open", upgraded_booking_id: 8800 };
  lodgify.bookings[8800] = { status: "Booked", is_deleted: true };
  assert.equal(await state(), "declined");
  lodgify.bookings[8800] = { status: "Booked", is_deleted: false };
  assert.equal(await state(), "confirmed");
});

// ---------------------------------------------------------------- robustness and limits

test("4. a cold start lists the account once however many calls arrive, and a quote reads only its own property", async () => {
  const properties = Array.from({ length: 50 }, (_, i) => ({ id: 1000 + i, name: `Home ${i}`, is_active: true, currency_code: "EUR" }));
  const rooms = Object.fromEntries(properties.map((p) => [p.id, [{ id: p.id + 5000, max_people: 4 }]]));
  const lodgify = fakeLodgify({ properties, rooms });
  const app = makeApp(lodgify);
  const token = await app.connect();
  await app.call("GET", "/v1/status", undefined, auth(token));
  // An hour on, everything the adapter knew is too old.
  app.advance(61 * 60_000);
  lodgify.calls.length = 0;
  const all = await Promise.all(Array.from({ length: 20 }, () => app.call("GET", "/v1/units", undefined, auth(token))));
  assert.ok(all.every((r) => r.status === 200 && r.json.units.length === 50));
  assert.equal(lodgify.calls.length, 52, "two list pages (the second is empty) and one call per property, once for all twenty");

  app.advance(61 * 60_000);
  lodgify.calls.length = 0;
  const stay = { ...STAY, unit: "1007-6007", check_in: "2027-03-20", check_out: "2027-03-22" };
  const quotes = await Promise.all(Array.from({ length: 5 }, () => app.call("POST", "/v1/quote", stay, auth(token))));
  assert.ok(quotes.every((r) => r.json.state === "quoteable"));
  const lookups = lodgify.calls.filter((c) => c.path.startsWith("/v2/properties"));
  assert.deepEqual(lookups.map((c) => c.path).sort(), ["/v2/properties/1007", "/v2/properties/1007/rooms"], "the unit's own property, once for all five");
  assert.equal(lodgify.calls.length, 2 + 5 * 4);
  // The unit must still be one this connection may offer.
  assert.equal((await app.call("POST", "/v1/quote", { ...stay, unit: "1007-1" }, auth(token))).status, 404);
  assert.equal((await app.call("POST", "/v1/quote", { ...stay, unit: "999-1" }, auth(token))).status, 404);
  const chosen = await app.connect({ property_ids: "1001" });
  await app.call("GET", "/v1/status", undefined, auth(chosen));
  app.advance(61 * 60_000);
  assert.equal((await app.call("POST", "/v1/quote", stay, auth(chosen))).status, 404, "not among the properties that connection chose");
});

test("4. a call that takes longer than BizPlug waits is answered 503 in time", async () => {
  const lodgify = fakeLodgify({ on: async (c) => (c.path.startsWith("/v1/quote/") ? (await new Promise((r) => setTimeout(r, 400)), undefined) : undefined) });
  const app = makeApp(lodgify, {}, { read: 80, write: 5_000 });
  const token = await app.connect();
  const started = Date.now();
  const r = await app.call("POST", "/v1/quote", STAY, auth(token));
  assert.equal(r.status, 503);
  assert.ok(Date.now() - started < 300);
  assert.equal(r.headers.get("retry-after"), "5");
});

test("12. a token sealed with another secret answers 401 at once, not 'did not answer in time'", async () => {
  const lodgify = fakeLodgify();
  const app = makeApp(lodgify);
  const token = await makeApp(lodgify).connect();
  lodgify.calls.length = 0;
  const started = Date.now();
  const r = await app.call("GET", "/v1/status", undefined, auth(token));
  assert.equal(r.status, 401);
  assert.equal(r.json.error.code, "unauthorized");
  assert.equal(lodgify.calls.length, 0, "Lodgify is never asked with a key that could not be read");
  assert.ok(Date.now() - started < 1000);
});

test("13. BizPlug's key set is not trusted forever, and is not fetched on every call", async () => {
  const lodgify = fakeLodgify();
  let up = true;
  let fetches = 0;
  const fetch = async (url: string, init: never) => {
    if (!url.includes("bizplug-keys")) return lodgify.fetch(url, init);
    fetches++;
    return up ? lodgify.fetch(url, init) : new Response("down", { status: 500 });
  };
  const app = makeApp({ ...lodgify, fetch } as never);
  const body = JSON.stringify({ fields: { api_key: KEY } });
  const signedConnect = () => app.handle(new Request("http://localhost/v1/connect", { method: "POST", headers: { "bizplug-signature": bizplugSignature("POST", "/v1/connect", body, {}, app.clock()) }, body }));
  assert.equal((await signedConnect()).status, 200);
  assert.equal(fetches, 1);
  up = false;
  // A day old and BizPlug's site down: the set it has is still used, and asked for again once a minute at most.
  app.advance(25 * 3600_000);
  assert.equal((await signedConnect()).status, 200);
  assert.equal((await signedConnect()).status, 200);
  assert.equal(fetches, 2);
  app.advance(61_000);
  assert.equal((await signedConnect()).status, 200);
  assert.equal(fetches, 3);
  // Past the hard limit it is refused, with 503 (not 401: the signature may be good).
  app.advance(KEYS_MAX_AGE_MS);
  assert.equal((await signedConnect()).status, 503);
  up = true;
  app.advance(61_000);
  assert.equal((await signedConnect()).status, 200);

  // With no key set at all, twenty calls at once make one request.
  const cold = fakeLodgify();
  let coldFetches = 0;
  const slow = async (url: string, init: never) => {
    if (!url.includes("bizplug-keys")) return cold.fetch(url, init);
    coldFetches++;
    await new Promise((r) => setTimeout(r, 30));
    return new Response("down", { status: 500 });
  };
  const app2 = makeApp({ ...cold, fetch: slow } as never);
  const answers = await Promise.all(Array.from({ length: 20 }, () => app2.handle(new Request("http://localhost/v1/connect", { method: "POST", headers: { "bizplug-signature": bizplugSignature("POST", "/v1/connect", body) }, body }))));
  assert.ok(answers.every((r) => r.status === 503));
  assert.equal(coldFetches, 1);
});

test("14, 15. names, labels, reasons and error messages stay inside the contract's lengths", async () => {
  const long = "Casa ".repeat(60);
  const properties = [{ id: 501, name: long, is_active: true, currency_code: "EUR" }];
  const rooms = { 501: [{ id: 901, name: long, max_people: 4 }, { id: 902, name: long, max_people: 2 }] };
  const app = makeApp(fakeLodgify({ properties, rooms }));
  const token = await app.connect();
  const units = (await app.call("GET", "/v1/units", undefined, auth(token))).json.units;
  for (const u of units) assert.ok(u.name.length <= 120, String(u.name.length));
  const ids = Array.from({ length: 50 }, (_, i) => 900_000_000_000 + i).join(",");
  const r = await app.call("POST", "/v1/connect", { fields: { api_key: KEY, property_ids: ids } });
  assert.equal(r.status, 400);
  assert.ok(r.json.error.message.length <= 300, String(r.json.error.message.length));
  assert.match(r.json.error.message, /and 45 more/);
  const s = await app.call("GET", "/v1/status", undefined, auth(token));
  assert.ok(s.json.label.length <= 120);
});

test("16. connect refuses an inventory BizPlug cannot use, and says which rentals are left out", async () => {
  const eur = PROPERTIES[0];
  const mixed = [eur, { ...PROPERTIES[1], currency_code: "USD" }];
  const two = await makeApp(fakeLodgify({ properties: mixed })).call("POST", "/v1/connect", { fields: { api_key: KEY } });
  assert.equal(two.status, 400);
  assert.match(two.json.error.message, /more than one currency \(EUR, USD\)/);
  // The same account connects when the business names the rentals of one currency.
  const one = await makeApp(fakeLodgify({ properties: mixed })).call("POST", "/v1/connect", { fields: { api_key: KEY, property_ids: "502" } });
  assert.equal(one.json.label, "Lodgify: 2 rentals in USD");
  // A named property without a usable currency is refused by name.
  const named = await makeApp(fakeLodgify({ properties: [eur, { ...PROPERTIES[1], currency_code: "HUF" }] })).call("POST", "/v1/connect", { fields: { api_key: KEY, property_ids: "501,502" } });
  assert.equal(named.status, 400);
  assert.match(named.json.error.message, /cannot be offered: 502/);
  // Unnamed, the unusable ones are dropped and the label says so.
  const app = makeApp(fakeLodgify({ properties: [eur, { ...PROPERTIES[1], currency_code: "HUF" }] }));
  const r = await app.call("POST", "/v1/connect", { fields: { api_key: KEY } });
  assert.equal(r.json.label, "Lodgify: 1 rental in EUR (2 left out: another currency or none)");
  const token = r.json.connection_token;
  assert.equal((await app.call("GET", "/v1/units", undefined, auth(token))).json.units.length, 1);
  app.advance(61_000);
  assert.equal((await app.call("GET", "/v1/status", undefined, auth(token))).json.label, "Lodgify: 1 rental in EUR (2 left out: another currency or none)");
});

test("17. a token nobody received leaves nothing behind, and connect answers within its deadline", async () => {
  const app = makeApp();
  // Connected twice, the first token never used: there is no record of either to clean up.
  await app.connect();
  const used = await app.connect();
  assert.equal((await app.call("GET", "/v1/status", undefined, auth(used))).status, 200);
  assert.deepEqual(app.watched.keys(), []);

  const slow = fakeLodgify({ on: async (c) => (c.path === "/v2/properties" ? (await new Promise((r) => setTimeout(r, 300)), undefined) : undefined) });
  const late = makeApp(slow, {}, { read: 50, write: 100 });
  const started = Date.now();
  const r = await late.call("POST", "/v1/connect", { fields: { api_key: KEY } });
  assert.equal(r.status, 503);
  assert.ok(Date.now() - started < 250);
  // The check that was still running ends on its own, and what it made is kept nowhere.
  await new Promise((r) => setTimeout(r, 400));
  assert.deepEqual(late.watched.keys(), []);
});

test("18. no database is needed to start: the adapter runs with the store it is given, or none", async () => {
  const lodgify = fakeLodgify();
  // No store at all: memory. Everything stay/1 asks of the adapter works.
  const { createLodgify } = await import("../src/app.ts");
  const made = createLodgify({ ADAPTER_BASE_URL: "http://localhost:8787", ...secrets(), ADAPTER_TEST_MODE: "on" }, { fetch: lodgify.fetch as never });
  const post = (path: string, body: unknown, token?: string) => made.handle(new Request(`http://localhost${path}`, { method: "POST", headers: { "bizplug-signature": "test", ...(token ? auth(token) : {}) }, body: JSON.stringify(body) }));
  const token = (await (await post("/v1/connect", { fields: { api_key: KEY } })).json()).connection_token;
  const day = (offset: number) => new Date(Date.now() + offset * 86_400_000).toISOString().slice(0, 10);
  const q = await (await post("/v1/quote", { unit: UNIT, check_in: day(20), check_out: day(22), adults: 2, children: 0 }, token)).json();
  assert.equal(q.state, "quoteable");
});

test("19. (see adapter.test.ts) the calendar has one rule for missing rates", () => undefined);

test("20. a 403 that is not Lodgify's own error is not 'connect again'", async () => {
  const html = makeApp(fakeLodgify({ on: (c) => (c.path.startsWith("/v1/availability/") ? new Response("<html>Access denied</html>", { status: 403, headers: { "content-type": "text/html" } }) : undefined) }));
  const r = await html.call("POST", "/v1/quote", STAY, auth(await html.connect()));
  assert.equal(r.status, 503);
  assert.equal(r.json.error.code, "upstream_unavailable");
  const own = makeApp(fakeLodgify({ on: (c) => (c.path.startsWith("/v1/availability/") ? lodgifyError(403, 999) : undefined) }));
  const r2 = await own.call("POST", "/v1/quote", STAY, auth(await own.connect()));
  assert.equal(r2.status, 401);
});

test("21. only a plain path under the base path is served", async () => {
  // Reads without a signature here, so that what is refused is refused for its path alone.
  const app = makeApp(fakeLodgify(), { REQUIRE_SIGNED_READS: "off" });
  const token = await app.connect();
  for (const target of ["//", "//evil.example/v1/units", "/v1//units", "//v1/units", "/\\evil.example/v1/units"]) {
    const res = await app.handle(new Request(`http://localhost${target}`, { headers: auth(token) }));
    assert.equal(res.status, 404, target);
  }
  // Through the real listener: an absolute address in the request line, and a doubled slash.
  const server = createServer(listener(app.handle));
  await new Promise<void>((ok) => server.listen(0, "127.0.0.1", ok));
  const port = (server.address() as { port: number }).port;
  const raw = (line: string) =>
    new Promise<string>((resolve) => {
      let out = "";
      const s = tcp(port, "127.0.0.1", () => s.write(`${line} HTTP/1.1\r\nHost: x\r\nAuthorization: Bearer ${token}\r\nConnection: close\r\n\r\n`));
      s.on("data", (d) => (out += d));
      s.on("close", () => resolve(out));
      setTimeout(() => s.destroy(), 1500);
    });
  try {
    assert.match(await raw("GET http://evil.example/v1/units"), /^HTTP\/1\.1 404/);
    assert.match(await raw("GET //evil.example/v1/units"), /^HTTP\/1\.1 404/);
    assert.match(await raw("GET //"), /^HTTP\/1\.1 404/);
    assert.match(await raw("GET /v1/units"), /^HTTP\/1\.1 200/);
  } finally {
    server.closeAllConnections();
    await new Promise((ok) => server.close(ok));
  }
});

test("22. a connection with nothing left to offer is not ok", async () => {
  const properties = [{ ...PROPERTIES[0] }];
  const app = makeApp(fakeLodgify({ properties }));
  const token = await app.connect();
  properties[0].is_active = false;
  app.advance(61_000);
  const r = await app.call("GET", "/v1/status", undefined, auth(token));
  assert.equal(r.status, 200);
  assert.equal(r.json.ok, false);
  assert.equal(r.json.units, 0);
  assert.match(r.json.label, /no rental in EUR to offer/);
});

test("24. dates far from today are refused before Lodgify is asked", async () => {
  const lodgify = fakeLodgify();
  const app = makeApp(lodgify);
  const token = await app.connect();
  lodgify.calls.length = 0;
  assert.equal((await app.call("POST", "/v1/quote", { ...STAY, check_in: "9999-12-28", check_out: "9999-12-30" }, auth(token))).status, 400);
  assert.equal((await app.call("POST", "/v1/quote", { ...STAY, check_in: "2031-03-12", check_out: "2031-03-14" }, auth(token))).status, 400);
  assert.equal((await app.call("GET", `/v1/calendar?unit=${UNIT}&from=9999-12-01&to=9999-12-31`, undefined, auth(token))).status, 400);
  assert.equal((await app.call("GET", `/v1/calendar?unit=${UNIT}&from=1990-01-01&to=1990-01-31`, undefined, auth(token))).status, 400);
  assert.equal(lodgify.calls.length, 0);
  assert.equal((await app.call("POST", "/v1/quote", { ...STAY, check_in: "2029-12-01", check_out: "2029-12-03" }, auth(token))).json.state, "quoteable");
});

