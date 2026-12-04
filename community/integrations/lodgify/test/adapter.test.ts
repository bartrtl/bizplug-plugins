import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { test } from "node:test";
import { verifyJws } from "../../kit/src/index.ts";
import { auth, BASE, fakeLodgify, HOTEL_ROOM, KEY, lodgifyError, makeApp, QUOTE, secrets, STAY, UNIT, type Period } from "./helpers.ts";

const free = (from: string, to: string): Period => ({ period_start: `${from}T00:00:00`, period_end: `${to}T00:00:00`, is_available: true, available: 1 });
const closed = (from: string, to: string): Period => ({ period_start: `${from}T00:00:00`, period_end: `${to}T00:00:00`, is_available: false, available: 0 });

// ---------------------------------------------------------------- connecting

test("the key set is public and names the signing key", async () => {
  const app = makeApp();
  const r = await app.call("GET", "/.well-known/jwks.json");
  assert.equal(r.status, 200);
  assert.equal(r.json.keys[0].crv, "Ed25519");
  assert.equal(r.json.keys[0].d, undefined);
});

test("connect checks the API key with Lodgify and answers a token and a label", async () => {
  const app = makeApp();
  const r = await app.call("POST", "/v1/connect", { fields: { api_key: KEY } });
  assert.equal(r.status, 200);
  assert.match(r.json.connection_token, /^ldg_[\w-]{40,}$/);
  // Casa Azul, and Hotel Sol's two room types. The inactive property and the one without a guest number are left out.
  assert.equal(r.json.label, "Lodgify: 3 rentals in EUR");
  assert.equal(app.lodgify.calls[0].key, KEY);
  const s = await app.call("GET", "/v1/status", undefined, auth(r.json.connection_token));
  assert.deepEqual(s.json, { ok: true, label: "Lodgify: 3 rentals in EUR", units: 3, billing: { state: "free" } });
});

test("connect refuses a key Lodgify refuses", async () => {
  const app = makeApp();
  const r = await app.call("POST", "/v1/connect", { fields: { api_key: "wrong-key" } });
  assert.equal(r.status, 400);
  assert.match(r.json.error.message, /refused this API key/);
});

test("a connection is kept nowhere: the token carries it sealed, and any instance of the deployment opens it", async () => {
  const lodgify = fakeLodgify();
  const deployment = secrets();
  const a = makeApp(lodgify, deployment);
  const token = await a.connect({ property_ids: "501", booking_url: "https://casa.example/book" });
  // Nothing was written for the connection: no record, no key, no token.
  assert.deepEqual(a.watched.keys(), []);
  // Nothing in the token can be read without the adapter's secret key.
  const inside = Buffer.from(token.slice(4), "base64url").toString("latin1");
  for (const text of [KEY, "casa.example", "501", "EUR"]) assert.ok(!token.includes(text) && !inside.includes(text), text);
  // Another instance of the same deployment, with its own memory and its own store, serves the token at once.
  const b = makeApp(lodgify, deployment);
  assert.deepEqual((await b.call("GET", "/v1/units", undefined, auth(token))).json.units.map((u: { id: string }) => u.id), ["501-901"]);
  // Another deployment (another secret key) does not, and neither does a token with one character changed.
  const stranger = makeApp(lodgify);
  assert.equal((await stranger.call("GET", "/v1/units", undefined, auth(token))).status, 401);
  const last = token.at(-1) === "A" ? "B" : "A";
  assert.equal((await a.call("GET", "/v1/units", undefined, auth(token.slice(0, -1) + last))).status, 401);
  assert.equal((await a.call("GET", "/v1/units", undefined, auth(`gst_${token.slice(4)}`))).status, 401);
});

test("connection details that would not fit in a token are refused with what to do", async () => {
  // A token is at most 2,048 characters (stay/1). The longest key and a very long page address do not fit in one.
  const noise = (n: number) => randomBytes(n).toString("base64url").slice(0, n);
  const longKey = noise(512);
  const app = makeApp(fakeLodgify({ keys: [longKey] }));
  const r = await app.call("POST", "/v1/connect", { fields: { api_key: longKey, booking_url: `https://casa.example/book?x=${noise(1900)}` } });
  assert.equal(r.status, 400);
  assert.match(r.json.error.message, /do not fit in a connection token/);
  // The same key with an ordinary address does.
  assert.equal((await app.call("POST", "/v1/connect", { fields: { api_key: longKey, booking_url: "https://casa.example/book?in={check_in}&out={check_out}" } })).status, 200);
});

test("connect needs BizPlug's signature and well-formed fields", async () => {
  const app = makeApp();
  const unsigned = await app.handle(new Request("http://localhost/v1/connect", { method: "POST", body: JSON.stringify({ fields: { api_key: KEY } }) }));
  assert.equal(unsigned.status, 401);
  for (const fields of [{}, { api_key: "" }, { api_key: "has space" }, { api_key: KEY, property_ids: "abc" }, { api_key: KEY, property_ids: "0501" }, { api_key: KEY, property_ids: "-1" }]) {
    const r = await app.call("POST", "/v1/connect", { fields });
    assert.equal(r.status, 400, JSON.stringify(fields));
  }
  assert.equal((await app.call("POST", "/v1/connect", { nothing: 1 })).status, 400);
  assert.equal((await app.call("POST", "/v1/connect", { fields: [] })).status, 400);
});

test("connect with property ids offers those, active or not, and refuses unknown or unofferable ones", async () => {
  const app = makeApp();
  const r = await app.call("POST", "/v1/connect", { fields: { api_key: KEY, property_ids: "503, 501" } });
  assert.equal(r.json.label, "Lodgify: 2 rentals in EUR");
  const u = await app.call("GET", "/v1/units", undefined, auth(r.json.connection_token));
  assert.deepEqual(u.json.units.map((x: { id: string }) => x.id), ["501-901", "503-904"]);
  assert.match((await app.call("POST", "/v1/connect", { fields: { api_key: KEY, property_ids: "999" } })).json.error.message, /no property 999/);
  assert.match((await app.call("POST", "/v1/connect", { fields: { api_key: KEY, property_ids: "504" } })).json.error.message, /cannot be offered: 504/);
});

test("connect refuses a booking page that is not a plain https address", async () => {
  const app = makeApp();
  for (const booking_url of ["http://casa.example/book", "https://{unit}.example/book", "https://user:pw@casa.example/", "https://casa.example:8443/book", "javascript:alert(1)", "https://localhost/book", "casa.example/book"]) {
    const r = await app.call("POST", "/v1/connect", { fields: { api_key: KEY, booking_url } });
    assert.equal(r.status, 400, booking_url);
  }
  assert.equal((await app.call("POST", "/v1/connect", { fields: { api_key: KEY, booking_url: "https://casa.example/book?in={check_in}" } })).status, 200);
});

test("an account with nothing to offer cannot connect", async () => {
  const app = makeApp(fakeLodgify({ properties: [{ id: 504, name: "No Capacity", is_active: true, currency_code: "EUR" }] }));
  const r = await app.call("POST", "/v1/connect", { fields: { api_key: KEY } });
  assert.equal(r.status, 400);
  assert.match(r.json.error.message, /no active property/);
});

test("disconnect revokes the token, on every instance that shares the store", async () => {
  const lodgify = fakeLodgify();
  const deployment = secrets();
  const a = makeApp(lodgify, deployment);
  const b = makeApp(lodgify, deployment, undefined, { store: a.store });
  const t = await a.connect();
  assert.equal((await b.call("GET", "/v1/status", undefined, auth(t))).status, 200);
  assert.equal((await a.call("DELETE", "/v1/connect", undefined, auth(t))).status, 200);
  assert.equal((await a.call("GET", "/v1/status", undefined, auth(t))).status, 401);
  // The other instance saw the connection work a moment ago: it asks the store again within a minute.
  b.advance(61_000);
  assert.equal((await b.call("GET", "/v1/status", undefined, auth(t))).status, 401);
  // All that is kept of the connection is that it ended: its id, never its key.
  assert.deepEqual(a.watched.keys().map((k) => k.replace(/:.*/, "")), ["revoked"]);
  assert.ok(!a.watched.text().includes(KEY));
});

test("a wrong or missing token answers 401", async () => {
  const app = makeApp();
  await app.connect();
  assert.equal((await app.call("GET", "/v1/units")).status, 401);
  assert.equal((await app.call("GET", "/v1/units", undefined, auth("ldg_not-a-real-token-at-all"))).status, 401);
});

// ---------------------------------------------------------------- units

test("units are room types: names, guests, text without HTML, https photos", async () => {
  const app = makeApp();
  const t = await app.connect();
  const r = await app.call("GET", "/v1/units", undefined, auth(t));
  assert.deepEqual(r.json.units, [
    { id: "501-901", name: "Casa Azul", max_guests: 6, bedrooms: 3, bathrooms: 2, description: "Three-bedroom villa above the bay.", photos: ["https://l.icdbcdn.com/oh/casa-azul.jpg"] },
    { id: "502-902", name: "Hotel Sol: Double", max_guests: 2, bedrooms: 1, bathrooms: 1, description: "A double room.", photos: ["https://cdn.example/sol.jpg"] },
    { id: "502-903", name: "Hotel Sol: Family room", max_guests: 4, bedrooms: 2, bathrooms: 1, description: "A small hotel.", photos: ["https://cdn.example/sol.jpg"] },
  ]);
});

test("at most 50 units, from the first 50 properties by name", async () => {
  const properties = Array.from({ length: 120 }, (_, i) => ({ id: 1000 + i, name: `Home ${String(119 - i).padStart(3, "0")}`, is_active: true, currency_code: "USD" }));
  const rooms = Object.fromEntries(properties.map((p) => [p.id, [{ id: p.id + 5000, max_people: 2 }]]));
  const lodgify = fakeLodgify({ properties, rooms });
  const app = makeApp(lodgify);
  const r = await app.call("POST", "/v1/connect", { fields: { api_key: KEY } });
  assert.equal(r.json.label, "Lodgify: 50 rentals in USD");
  assert.equal(lodgify.to("/v2/properties?").length + lodgify.calls.filter((c) => c.path === "/v2/properties").length, 3, "three pages of 50");
  const u = await app.call("GET", "/v1/units", undefined, auth(r.json.connection_token));
  assert.equal(u.json.units.length, 50);
  assert.equal(u.json.units[0].name, "Home 000");
  assert.equal(u.json.units[49].name, "Home 049");
});

test("the list of units is kept in memory: five minutes for /v1/units, an hour for looking a unit up", async () => {
  const lodgify = fakeLodgify();
  const app = makeApp(lodgify);
  const t = await app.connect();
  const listings = () => lodgify.calls.filter((c) => c.path.startsWith("/v2/properties")).length;
  const atConnect = listings();
  // BizPlug asks for the status right after connecting: the account was just read.
  await app.call("GET", "/v1/status", undefined, auth(t));
  await app.call("GET", "/v1/units", undefined, auth(t));
  assert.equal(listings(), atConnect, "served from memory");
  app.advance(61_000);
  await app.call("GET", "/v1/status", undefined, auth(t));
  const afterStatus = listings();
  assert.ok(afterStatus > atConnect, "status asks Lodgify after a minute");
  // Ten minutes on, a quote still finds its unit without listing the account: four Lodgify calls, no more.
  app.advance(10 * 60_000);
  const before = lodgify.calls.length;
  assert.equal((await app.call("POST", "/v1/quote", { ...STAY, check_in: "2027-03-20", check_out: "2027-03-22" }, auth(t))).json.state, "quoteable");
  assert.equal(lodgify.calls.length - before, 4);
  assert.equal(listings(), afterStatus);
  await app.call("GET", "/v1/units", undefined, auth(t));
  assert.ok(listings() > afterStatus, "/v1/units reads the account again after five minutes");
  app.advance(61 * 60_000);
  await app.call("POST", "/v1/quote", { ...STAY, check_in: "2027-03-20", check_out: "2027-03-22" }, auth(t));
  assert.ok(lodgify.calls.length - before > 8, "after an hour the unit is looked up afresh");
});

test("a property that is gone when its room types are asked for is left out", async () => {
  const app = makeApp(fakeLodgify({ rooms: { 501: [{ id: 901, max_people: 6 }] } }));
  const r = await app.call("POST", "/v1/connect", { fields: { api_key: KEY } });
  assert.equal(r.json.label, "Lodgify: 1 rental in EUR");
  const failing = makeApp(fakeLodgify({ on: (c) => (c.path === "/v2/properties/502/rooms" ? lodgifyError(500, 666) : undefined) }));
  assert.equal((await failing.call("POST", "/v1/connect", { fields: { api_key: KEY } })).status, 503);
});

// ---------------------------------------------------------------- calendar

test("the calendar marks a day free only when Lodgify does, with the shortest stay's rate", async () => {
  const lodgify = fakeLodgify({ periods: () => [free("2027-03-10", "2027-03-11"), closed("2027-03-12", "2027-03-14"), free("2027-03-15", "2027-03-16")] });
  const app = makeApp(lodgify);
  const t = await app.connect();
  const r = await app.call("GET", `/v1/calendar?unit=${UNIT}&from=2027-03-10&to=2027-03-17`, undefined, auth(t));
  assert.equal(r.status, 200);
  assert.equal(r.json.currency, "EUR");
  assert.equal(r.json.minor_unit, true);
  assert.deepEqual(r.json.days, [
    { date: "2027-03-10", available: true, price: 12050, min_nights: 2 },
    { date: "2027-03-11", available: true, price: 12050, min_nights: 2 },
    { date: "2027-03-12", available: false, min_nights: 2 },
    { date: "2027-03-13", available: false, min_nights: 2 },
    // The last day of a closed period: taken, or the day the guest leaves. Shown as not available.
    { date: "2027-03-14", available: false, min_nights: 2 },
    { date: "2027-03-15", available: true, price: 12050, min_nights: 2 },
    { date: "2027-03-16", available: true, price: 12050, min_nights: 2 },
    // Lodgify did not answer for this day.
    { date: "2027-03-17", available: false, min_nights: 2 },
  ]);
  const a = lodgify.to("/v1/availability/501/901")[0];
  assert.equal(a.query.get("periodStart"), "2027-03-10");
  assert.equal(a.query.get("periodEnd"), "2027-03-17");
  const rates = lodgify.to("/v1/rates/calendar")[0];
  assert.deepEqual([rates.query.get("houseId"), rates.query.get("roomTypeId"), rates.query.get("startDate"), rates.query.get("endDate")], ["501", "901", "2027-03-10", "2027-03-17"]);
});

test("a date's own rate wins over the default, and the lowest tier is shown", async () => {
  const rates = [
    { date: null, is_default: true, prices: [{ min_stay: 7, max_stay: 30, price_per_day: 80 }, { min_stay: 1, max_stay: 6, price_per_day: 100 }] },
    { date: "2027-03-11T00:00:00", is_default: false, prices: [{ min_stay: 3, max_stay: 30, price_per_day: 150.25 }] },
  ];
  const app = makeApp(fakeLodgify({ rates }));
  const t = await app.connect();
  const r = await app.call("GET", `/v1/calendar?unit=${UNIT}&from=2027-03-10&to=2027-03-11`, undefined, auth(t));
  assert.deepEqual(r.json.days, [
    { date: "2027-03-10", available: true, price: 10000 },
    { date: "2027-03-11", available: true, price: 15025, min_nights: 3 },
  ]);
});

test("the calendar needs the rates: without them it answers 503, whatever the reason", async () => {
  // BizPlug blocks a day without a price, so days without the rates would only mislead.
  for (const answer of [() => lodgifyError(400, 901), () => lodgifyError(500, 666), () => new Response("<html>", { status: 200 }), () => new Response("{}", { status: 200 })]) {
    const app = makeApp(fakeLodgify({ on: (c) => (c.path === "/v1/rates/calendar" ? answer() : undefined) }));
    const t = await app.connect();
    const r = await app.call("GET", `/v1/calendar?unit=${UNIT}&from=2027-03-10&to=2027-03-11`, undefined, auth(t));
    assert.equal(r.status, 503);
    assert.equal(r.json.error.code, "upstream_unavailable");
  }
});

test("the calendar refuses bad ranges, impossible dates and unknown units", async () => {
  const app = makeApp();
  const t = await app.connect();
  const get = (q: string) => app.call("GET", `/v1/calendar?${q}`, undefined, auth(t));
  assert.equal((await get(`unit=${UNIT}&from=2027-03-01&to=2027-05-02`)).status, 400, "63 days");
  assert.equal((await get(`unit=${UNIT}&from=2027-03-01&to=2027-05-01`)).status, 200, "62 days");
  assert.equal((await get(`unit=${UNIT}&from=2027-02-30&to=2027-03-02`)).status, 400);
  assert.equal((await get(`unit=${UNIT}&from=2027-03-05&to=2027-03-02`)).status, 400);
  assert.equal((await get(`unit=${UNIT}&from=today&to=tomorrow`)).status, 400);
  assert.equal((await get("unit=999-999&from=2027-03-01&to=2027-03-02")).status, 404);
  assert.equal((await get("unit=../x&from=2027-03-01&to=2027-03-02")).status, 400);
});

test("an account in a currency whose digits are not safe cannot connect", async () => {
  const properties = [{ id: 501, name: "Budapest Flat", is_active: true, currency_code: "HUF", rooms: [] }];
  const app = makeApp(fakeLodgify({ properties }));
  const r = await app.call("POST", "/v1/connect", { fields: { api_key: KEY } });
  assert.equal(r.status, 400);
  assert.match(r.json.error.message, /currency whose amounts this adapter can pass on safely/);
});

test("yen have no decimals: 15000 is 15000", async () => {
  const properties = [{ id: 501, name: "Kyoto House", is_active: true, currency_code: "JPY" }];
  const app = makeApp(fakeLodgify({ properties, rates: [{ date: null, is_default: true, prices: [{ min_stay: 1, price_per_day: 15000 }] }] }));
  const t = await app.connect();
  const r = await app.call("GET", `/v1/calendar?unit=${UNIT}&from=2027-03-10&to=2027-03-10`, undefined, auth(t));
  assert.deepEqual(r.json.days, [{ date: "2027-03-10", available: true, price: 15000 }]);
});

// ---------------------------------------------------------------- quote

test("a quote is Lodgify's own total, signed as a Vacation Rental Protocol offer", async () => {
  const lodgify = fakeLodgify();
  const app = makeApp(lodgify);
  const t = await app.connect();
  const r = await app.call("POST", "/v1/quote", STAY, auth(t));
  assert.equal(r.status, 200);
  assert.equal(r.json.state, "quoteable");
  const { offer, signature } = r.json.offer;
  const keys = (await app.call("GET", "/.well-known/jwks.json")).json;
  const v = verifyJws(signature.jws, keys);
  assert.ok(v.ok);
  assert.deepEqual(v.ok && v.payload, offer);
  assert.equal(offer.kind, "verified_stay_offer");
  assert.equal(offer.canonical_domain, "lodgify.adapter.example");
  assert.equal(offer.node_id, "lodgify");
  assert.deepEqual(offer.request, { check_in: "2027-03-12", check_out: "2027-03-14", guests: 3, unit: UNIT, adults: 2, children: 1 });
  assert.deepEqual(offer.property, { property_id: UNIT, name: "Casa Azul" });
  assert.deepEqual(offer.availability, { available: true });
  assert.deepEqual(offer.price, { currency: "EUR", agent_total: 29305, minor_unit: true, exact: true, adjustments: [{ label: "Cleaning fee", amount: 4000 }, { label: "Taxes", amount: 1205 }] });
  assert.deepEqual(offer.rules, { check_in_time: "15:00", check_out_time: "11:00", pets: "not allowed" });
  // No booking page was given: the only way to book is a request to the host.
  assert.deepEqual(offer.booking, { checkout: ["host_confirms"] });
  assert.equal(offer.agent_permission.may_quote_as_official_direct_offer, true);
  assert.equal(Date.parse(offer.valid_until) - Date.parse(offer.generated_at), 10 * 60_000);

  const q = lodgify.to("/v1/quote/501")[0];
  assert.equal(q.query.get("arrival"), "2027-03-12");
  assert.equal(q.query.get("departure"), "2027-03-14");
  assert.equal(q.query.get("roomTypes[0].Id"), "901");
  assert.equal(q.query.get("roomTypes[0].guest_breakdown.adults"), "2");
  assert.equal(q.query.get("roomTypes[0].guest_breakdown.children"), "1");
  assert.equal(q.key, KEY);
});

test("with a booking page, the offer carries a link on the adapter's own host", async () => {
  const app = makeApp();
  const t = await app.connect({ booking_url: "https://casa.example/book?arrival={check_in}&departure={check_out}&adults={adults}&kids={children}&room={room_type_id}" });
  const r = await app.call("POST", "/v1/quote", STAY, auth(t));
  const { booking } = r.json.offer.offer;
  assert.deepEqual(booking.checkout, ["partner_link", "host_confirms"]);
  // The link is the adapter's own: its target travels sealed inside it, so the address shows nothing of the page.
  assert.match(booking.direct_booking_url, new RegExp(`^${BASE}/go/[A-Za-z0-9_-]{40,}$`));
  assert.ok(!booking.direct_booking_url.includes("casa"));
  const go = await app.browse(booking.direct_booking_url);
  assert.equal(go.status, 302);
  assert.equal(go.location, "https://casa.example/book?arrival=2027-03-12&departure=2027-03-14&adults=2&kids=1&room=901");
});

test("a night Lodgify certainly marks taken is signed unavailable, with nearby dates", async () => {
  const lodgify = fakeLodgify({ periods: (from, to) => [free(from, "2027-03-11"), closed("2027-03-12", "2027-03-14"), free("2027-03-15", to)] });
  const app = makeApp(lodgify);
  const t = await app.connect();
  const r = await app.call("POST", "/v1/quote", STAY, auth(t));
  assert.equal(r.json.state, "unavailable");
  assert.deepEqual(r.json.offer.offer.availability, { available: false, reason: "dates_unavailable" });
  assert.equal(r.json.offer.offer.price, undefined);
  assert.ok(verifyJws(r.json.offer.signature.jws, (await app.call("GET", "/.well-known/jwks.json")).json).ok);
  // Same length, every night free: leaving on the 11th or the 12th, or arriving from the 15th.
  assert.deepEqual(r.json.alternatives, [
    { check_in: "2027-03-09", check_out: "2027-03-11" },
    { check_in: "2027-03-10", check_out: "2027-03-12" },
    { check_in: "2027-03-15", check_out: "2027-03-17" },
  ]);
});

test("arriving on the last day of a closed period: Lodgify's quote alone does not make it quoteable", async () => {
  // 10 to 12 March is closed. Whether the 12th is a taken night or the day that guest leaves is not documented.
  const periods = (from: string, to: string) => [free(from, "2027-03-09"), closed("2027-03-10", "2027-03-12"), free("2027-03-13", to)];
  const app = makeApp(fakeLodgify({ periods }));
  const t = await app.connect();
  const r = await app.call("POST", "/v1/quote", STAY, auth(t));
  assert.equal(r.json.state, "unknown");
  assert.equal(r.json.offer, undefined);
  assert.match(r.json.reason, /first day after a booking/);

  // When Lodgify itself refuses the stay, that is its word, and it is signed.
  const refused = makeApp(fakeLodgify({ periods, on: (c) => (c.path.startsWith("/v1/quote/") ? lodgifyError(400, "PropertyNotAvailable") : undefined) }));
  const t2 = await refused.connect();
  const r2 = await refused.call("POST", "/v1/quote", STAY, auth(t2));
  assert.equal(r2.json.state, "unavailable");
  assert.equal(r2.json.offer.offer.availability.reason, "dates_unavailable");
});

test("Lodgify's own refusals are signed unavailable, by number or by name, as an error or as a warning", async () => {
  for (const [code, reason] of [[902, "below_minimum_stay"], ["MinStayRequired", "below_minimum_stay"], ["902", "below_minimum_stay"], [911, "dates_unavailable"], ["MaxStayExceeded", "above_maximum_stay"]] as const) {
    const app = makeApp(fakeLodgify({ on: (c) => (c.path.startsWith("/v1/quote/") ? lodgifyError(400, code) : undefined) }));
    const t = await app.connect();
    const r = await app.call("POST", "/v1/quote", STAY, auth(t));
    assert.equal(r.json.state, "unavailable", String(code));
    assert.equal(r.json.offer.offer.availability.reason, reason);
    // Other dates of the same length are suggested only when the dates are the problem.
    assert.equal(Array.isArray(r.json.alternatives), reason === "dates_unavailable", String(code));
  }
  const warned = makeApp(fakeLodgify({ quote: [{ ...QUOTE, warnings: [{ type: "MinStayRequired", message: "Minimum stay is 3 nights" }] }] }));
  const t = await warned.connect();
  const r = await warned.call("POST", "/v1/quote", STAY, auth(t));
  assert.equal(r.json.state, "unavailable");
  assert.equal(r.json.offer.offer.availability.reason, "below_minimum_stay");
});

test("any other refusal or warning is unknown, never unavailable", async () => {
  for (const code of [909, 910, 901, 940, 996, 666, "SomethingNew", null, { nested: true }]) {
    const app = makeApp(fakeLodgify({ on: (c) => (c.path.startsWith("/v1/quote/") ? lodgifyError(400, code) : undefined) }));
    const t = await app.connect();
    const r = await app.call("POST", "/v1/quote", STAY, auth(t));
    assert.equal(r.json.state, "unknown", JSON.stringify(code));
    assert.equal(r.json.offer, undefined);
  }
  for (const warnings of [[{ type: "NoRateDefined" }], [{ type: 7 }], "text", [null]]) {
    const app = makeApp(fakeLodgify({ quote: [{ ...QUOTE, warnings }] }));
    const t = await app.connect();
    const r = await app.call("POST", "/v1/quote", STAY, auth(t));
    assert.equal(r.json.state, "unknown", JSON.stringify(warnings));
  }
});

test("several rate plans: one usable quote is read, two are not", async () => {
  const one = makeApp(fakeLodgify({ quote: [{ ...QUOTE, warnings: [{ type: "MinStayRequired" }] }, QUOTE] }));
  assert.equal((await one.call("POST", "/v1/quote", STAY, auth(await one.connect()))).json.state, "quoteable");
  const two = makeApp(fakeLodgify({ quote: [QUOTE, { ...QUOTE, total: 310.05, rent: 258 }] }));
  const r = await two.call("POST", "/v1/quote", STAY, auth(await two.connect()));
  assert.equal(r.json.state, "unknown");
  assert.match(r.json.reason, /several rate plans/);
});

test("a total is signed only when the quote's parts add up to it", async () => {
  const state = async (quote: unknown) => {
    const app = makeApp(fakeLodgify({ quote }));
    return (await app.call("POST", "/v1/quote", STAY, auth(await app.connect()))).json;
  };
  // The discount taken off the rent.
  const a = await state([{ ...QUOTE, rent: 261, discount: 20 }]);
  assert.deepEqual(a.offer.offer.price.adjustments, [{ label: "Cleaning fee", amount: 4000 }, { label: "Discount", amount: -2000 }, { label: "Taxes", amount: 1205 }]);
  // The rent already has the discount off: no discount line, the same total.
  const b = await state([{ ...QUOTE, discount: 20 }]);
  assert.equal(b.offer.offer.price.agent_total, 29305);
  assert.deepEqual(b.offer.offer.price.adjustments, [{ label: "Cleaning fee", amount: 4000 }, { label: "Taxes", amount: 1205 }]);
  // A security deposit that is in the total is shown as one.
  const c = await state([{ ...QUOTE, security_deposit: 200, total: 493.05 }]);
  assert.deepEqual(c.offer.offer.price.adjustments.at(-1), { label: "Security deposit", amount: 20000 });
  // A security deposit that is not in the total is not shown.
  const d = await state([{ ...QUOTE, security_deposit: 200 }]);
  assert.equal(d.offer.offer.price.agent_total, 29305);
  // Add-ons Lodgify put in the quote count.
  const e = await state([{ ...QUOTE, add_ons: [{ id: 1, name: "Linen", value: 15 }], total: 308.05 }]);
  assert.deepEqual(e.offer.offer.price.adjustments[1], { label: "Linen", amount: 1500 });

  for (const bad of [
    { ...QUOTE, total: 300 },
    { ...QUOTE, total: 0 },
    { ...QUOTE, total: -293.05 },
    { ...QUOTE, total: "293.05" },
    { ...QUOTE, total: undefined },
    { ...QUOTE, rent: undefined },
    { ...QUOTE, rent: -241, total: -188.95 },
    { ...QUOTE, taxes: -12.05, total: 268.95 },
    { ...QUOTE, fees: [{ name: "Refund", value: -40 }], total: 213.05 },
    { ...QUOTE, fees: "none" },
    { ...QUOTE, currency: "eur" },
    { ...QUOTE, currency: undefined },
    { ...QUOTE, total: 293.055 },
    { ...QUOTE, total: Number.NaN },
  ]) {
    const r = await state([bad]);
    assert.equal(r.state, "unknown", JSON.stringify(bad));
    assert.equal(r.offer, undefined);
  }
  for (const notAList of [[], [null], ["x"], [[QUOTE]]]) assert.equal((await state(notAList)).state, "unknown");
});

test("a quote Lodgify gives for a stay shorter than its own rates list is unknown", async () => {
  const app = makeApp(fakeLodgify({ rates: [{ date: null, is_default: true, prices: [{ min_stay: 3, max_stay: 30, price_per_day: 120.5 }] }] }));
  const r = await app.call("POST", "/v1/quote", STAY, auth(await app.connect()));
  assert.equal(r.json.state, "unknown");
  assert.match(r.json.reason, /shorter than the shortest stay/);
});

test("more guests than the room type hosts is unavailable, without asking Lodgify", async () => {
  const lodgify = fakeLodgify();
  const app = makeApp(lodgify);
  const t = await app.connect();
  await app.call("GET", "/v1/units", undefined, auth(t));
  const n = lodgify.calls.length;
  const r = await app.call("POST", "/v1/quote", { ...STAY, unit: HOTEL_ROOM, adults: 4, children: 1 }, auth(t));
  assert.equal(r.json.state, "unavailable");
  assert.equal(r.json.offer.offer.availability.reason, "too_many_guests");
  assert.equal(lodgify.calls.length, n);
});

test("nights Lodgify did not answer for are unknown", async () => {
  const app = makeApp(fakeLodgify({ periods: () => [free("2027-03-12", "2027-03-12")] }));
  const r = await app.call("POST", "/v1/quote", STAY, auth(await app.connect()));
  assert.equal(r.json.state, "unknown");
  assert.match(r.json.reason, /did not cover/);
});

test("the day of departure does not have to be free", async () => {
  const app = makeApp(fakeLodgify({ periods: (from) => [free(from, "2027-03-13"), closed("2027-03-14", "2027-03-20")] }));
  const r = await app.call("POST", "/v1/quote", STAY, auth(await app.connect()));
  assert.equal(r.json.state, "quoteable");
});

test("a quote in another currency than the rental's is unknown", async () => {
  const app = makeApp(fakeLodgify({ quote: [{ ...QUOTE, currency: "USD" }] }));
  const r = await app.call("POST", "/v1/quote", STAY, auth(await app.connect()));
  assert.equal(r.json.state, "unknown");
  assert.match(r.json.reason, /quoted in USD/);
});

test("the quote refuses stays that cannot be", async () => {
  const app = makeApp();
  const t = await app.connect();
  const q = (over: Record<string, unknown>) => app.call("POST", "/v1/quote", { ...STAY, ...over }, auth(t));
  assert.equal((await q({ check_in: "2027-02-30" })).status, 400);
  assert.equal((await q({ check_out: "2027-03-12" })).status, 400);
  assert.equal((await q({ check_in: "2027-02-20", check_out: "2027-02-22" })).status, 400, "passed");
  assert.equal((await q({ check_out: "2028-03-14" })).status, 400, "over 365 nights");
  assert.equal((await q({ adults: 0 })).status, 400);
  assert.equal((await q({ adults: 1.5 })).status, 400);
  assert.equal((await q({ children: -1 })).status, 400);
  assert.equal((await q({ children: "1" })).status, 400);
  assert.equal((await q({ unit: "nope" })).status, 404);
  assert.equal((await q({ unit: 501 })).status, 400);
  const notJson = await app.handle(new Request("http://localhost/v1/quote", { method: "POST", headers: auth(t), body: "{" }));
  assert.equal(notJson.status, 400);
  const list = await app.handle(new Request("http://localhost/v1/quote", { method: "POST", headers: auth(t), body: "[1]" }));
  assert.equal(list.status, 400);
  // A quote writes nothing: not the stay, not the price, not the link.
  assert.equal((await q({})).json.state, "quoteable");
  assert.deepEqual(app.watched.keys(), []);
});

test("yesterday's check-in is allowed and read from that day on", async () => {
  const lodgify = fakeLodgify();
  const app = makeApp(lodgify);
  const t = await app.connect();
  const r = await app.call("POST", "/v1/quote", { ...STAY, check_in: "2027-02-28", check_out: "2027-03-02" }, auth(t));
  assert.equal(r.json.state, "quoteable");
  assert.equal(lodgify.to("/v1/availability/")[0].query.get("periodStart"), "2027-02-28");
});

test("a long stay is read in one call, without the week either side", async () => {
  const lodgify = fakeLodgify({ rates: [{ date: null, is_default: true, prices: [{ min_stay: 1, price_per_day: 100 }] }] });
  const app = makeApp(lodgify);
  const t = await app.connect();
  const r = await app.call("POST", "/v1/quote", { ...STAY, check_in: "2027-04-01", check_out: "2027-07-01" }, auth(t));
  assert.equal(r.json.state, "quoteable");
  const a = lodgify.to("/v1/availability/")[0];
  assert.deepEqual([a.query.get("periodStart"), a.query.get("periodEnd")], ["2027-04-01", "2027-07-01"]);
});

test("a dead key answers 401, a rate limit 503 with Retry-After, a timeout 503", async () => {
  const lodgify = fakeLodgify();
  const app = makeApp(lodgify);
  const t = await app.connect();
  await app.call("GET", "/v1/units", undefined, auth(t));
  lodgify.revoke(KEY);
  const dead = await app.call("POST", "/v1/quote", STAY, auth(t));
  assert.equal(dead.status, 401);
  assert.equal(dead.json.error.code, "unauthorized");
  app.advance(61_000);
  assert.equal((await app.call("GET", "/v1/status", undefined, auth(t))).status, 401);

  const moved = makeApp(fakeLodgify({ on: (c) => (c.path.startsWith("/v1/availability/") ? new Response(null, { status: 302, headers: { location: "https://evil.example/" } }) : undefined) }));
  const m = await moved.call("POST", "/v1/quote", STAY, auth(await moved.connect()));
  assert.equal(m.status, 503, "a redirect is never followed");
  assert.ok(moved.lodgify.calls.every((c) => c.url.startsWith("https://api.lodgify.com/")));

  const limited = makeApp(fakeLodgify({ on: (c) => (c.path.startsWith("/v1/quote/") ? new Response("Too many", { status: 429 }) : undefined) }));
  const r = await limited.call("POST", "/v1/quote", STAY, auth(await limited.connect()));
  assert.equal(r.status, 503);
  assert.equal(r.headers.get("retry-after"), "60");

  const limitedRates = makeApp(fakeLodgify({ on: (c) => (c.path === "/v1/rates/calendar" ? new Response("", { status: 429, headers: { "retry-after": "7" } }) : undefined) }));
  const r2 = await limitedRates.call("POST", "/v1/quote", STAY, auth(await limitedRates.connect()));
  assert.equal(r2.status, 503);
  assert.equal(r2.headers.get("retry-after"), "7");

  const down = makeApp(fakeLodgify({ on: (c) => { if (c.path.startsWith("/v1/quote/")) throw new Error("socket"); return undefined; } }));
  assert.equal((await down.call("POST", "/v1/quote", STAY, auth(await down.connect()))).status, 503);

  const html = makeApp(fakeLodgify({ on: (c) => (c.path.startsWith("/v1/availability/") ? new Response("<html>", { status: 200 }) : undefined) }));
  assert.equal((await html.call("POST", "/v1/quote", STAY, auth(await html.connect()))).status, 503);
});

test("rules and settings are optional: a quote does not fail when the settings do", async () => {
  const app = makeApp(fakeLodgify({ on: (c) => (c.path === "/v2/rates/settings" ? lodgifyError(500, 666) : undefined) }));
  const r = await app.call("POST", "/v1/quote", STAY, auth(await app.connect()));
  assert.equal(r.json.state, "quoteable");
  assert.deepEqual(r.json.offer.offer.rules, { pets: "not allowed" });
  const flexible = makeApp(fakeLodgify({ settings: { check_in_hour: -1, check_out_hour: 24 } }));
  const r2 = await flexible.call("POST", "/v1/quote", { ...STAY, unit: HOTEL_ROOM }, auth(await flexible.connect()));
  assert.deepEqual(r2.json.offer.offer.rules, {});
});

test("a base URL with a path serves under it and nowhere else", async () => {
  const app = makeApp(fakeLodgify(), { ADAPTER_BASE_URL: "https://stays.adapters.example/lodgify" });
  const t = await app.connect({ booking_url: "https://casa.example/book" });
  const r = await app.call("POST", "/v1/quote", STAY, auth(t));
  assert.equal(r.json.offer.offer.canonical_domain, "stays.adapters.example");
  assert.match(r.json.offer.offer.booking.direct_booking_url, /^https:\/\/stays\.adapters\.example\/lodgify\/go\/[A-Za-z0-9_-]{40,}$/);
  assert.equal((await app.browse(r.json.offer.offer.booking.direct_booking_url)).location, "https://casa.example/book");
  const outside = await app.handle(new Request("http://localhost/v1/status", { headers: auth(t) }));
  assert.equal(outside.status, 404);
  const other = await app.handle(new Request("http://localhost/lodgifyx/v1/status", { headers: auth(t) }));
  assert.equal(other.status, 404);
  // Whoever opens the address sees what answers there, and nothing else.
  const about = await app.call("GET", "/");
  assert.deepEqual(about.json, { adapter: "lodgify", contract: "stay/1", jwks_url: "https://stays.adapters.example/lodgify/.well-known/jwks.json" });
});
