/**
 * What the adapter promises BizPlug, and what it must never do, checked against the stand-in (helpers.ts). Every
 * call here is signed the way BizPlug signs it. Keep these when you change the adapter for your booking system:
 * most of them are about stay/1, not about Starter PMS.
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import { payloadOf, verifyJws, type Jwk } from "../../src/index.ts";
import { BASE, KEY, STAY, STAY_TOTAL, fakePms, makeApp, secrets } from "./helpers.ts";

type App = ReturnType<typeof makeApp>;
/** A signed quote for `stay`, and the body /v1/book takes for it. */
async function quoteFor(app: App, token: string, stay: Record<string, unknown> = STAY) {
  const r = await app.bizplug.call("POST", "/v1/quote", { token, body: stay });
  assert.equal(r.status, 200, r.text);
  const jws = r.json.offer?.signature.jws as string;
  const body = (method: string) => ({ method, offer: jws, ...stay, guest: { name: "Ana Silva", email: "ana@example.com", phone: "+351 912 345 678" } });
  return { answer: r.json, offer: r.json.offer?.offer as Record<string, any>, jws, body }; // eslint-disable-line @typescript-eslint/no-explicit-any
}

test("connect: the key is checked with the booking system, and the token carries the connection", async () => {
  const app = makeApp();
  const r = await app.bizplug.call("POST", "/v1/connect", { body: { fields: { api_key: KEY } } });
  assert.equal(r.status, 200, r.text);
  assert.equal(r.json.label, "Starter PMS: Casa Azul (2 rooms)");
  const token = r.json.connection_token as string;
  assert.match(token, /^str_[A-Za-z0-9_-]+$/);
  assert.ok(token.length < 300 && !token.includes(KEY));
  assert.equal(app.memory.size, 1, "nothing is kept but the signature that was used");

  // BizPlug asks for the status right after connecting: answered from what was just read.
  const asked = app.pms.calls.length;
  const status = await app.bizplug.call("GET", "/v1/status", { token });
  assert.deepEqual(status.json, { ok: true, label: "Starter PMS: Casa Azul (2 rooms)", units: 2, billing: { state: "free" } });
  assert.equal(app.pms.calls.length, asked);

  for (const fields of [{}, { api_key: "" }, { api_key: "wrong-key" }, { api_key: "bad key\n" }, { api_key: KEY, booking_url: "http://casa-azul.example/book" }, { api_key: KEY, booking_url: "https://user:pw@casa-azul.example" }]) {
    const no = await app.bizplug.call("POST", "/v1/connect", { body: { fields } });
    assert.equal(no.status, 400, JSON.stringify(fields));
    assert.equal(no.json.error.code, "invalid_request");
  }
});

test("connect: an account whose prices cannot be passed on safely is refused with the reason", async () => {
  const app = makeApp({ pms: fakePms({ currency: "HUF" }) });
  const r = await app.bizplug.call("POST", "/v1/connect", { body: { fields: { api_key: KEY } } });
  assert.equal(r.status, 400);
  assert.match(r.json.error.message, /HUF/);
});

test("BizPlug's signature is required on every call, and a token alone opens nothing", async () => {
  const app = makeApp();
  assert.equal((await app.bizplug.call("POST", "/v1/connect", { body: { fields: { api_key: KEY } }, signature: false })).status, 401);
  const token = await app.connect();
  assert.equal((await app.bizplug.call("GET", "/v1/units", { token, signature: false })).status, 401);
  const once = app.bizplug.signature("GET", "/v1/units");
  assert.equal((await app.bizplug.call("GET", "/v1/units", { token, signature: once })).status, 200);
  assert.equal((await app.bizplug.call("GET", "/v1/units", { token, signature: once })).status, 401, "the same signature a second time");
  assert.equal((await app.bizplug.call("GET", "/v1/units", { token: `${token.slice(0, -4)}AAAA` })).status, 401, "a changed token");
  assert.equal((await app.bizplug.call("GET", "/v1/units")).status, 401, "no token");
});

test("units: what a guest can book, as plain text", async () => {
  const app = makeApp();
  const r = await app.bizplug.call("GET", "/v1/units", { token: await app.connect() });
  assert.deepEqual(r.json, {
    units: [
      { id: "villa", name: "Villa Azul", max_guests: 6, bedrooms: 3, description: "Three bedrooms above the bay." },
      { id: "studio", name: "Garden studio", max_guests: 2, bedrooms: 1 },
    ],
  });
});

test("calendar: one entry for every day asked about, prices in minor units, a taken night closed", async () => {
  const app = makeApp();
  const token = await app.connect();
  app.pms.reservations.set("R1", { id: "R1", room: "villa", from: "2027-04-13", to: "2027-04-14", status: "confirmed" });
  const r = await app.bizplug.call("GET", "/v1/calendar?unit=villa&from=2027-04-12&to=2027-04-17", { token });
  assert.equal(r.status, 200, r.text);
  assert.deepEqual({ unit: r.json.unit, currency: r.json.currency, minor_unit: r.json.minor_unit }, { unit: "villa", currency: "EUR", minor_unit: true });
  assert.deepEqual(r.json.days, [
    { date: "2027-04-12", available: true, price: 24000, min_nights: 2 },
    { date: "2027-04-13", available: false, min_nights: 2 },
    { date: "2027-04-14", available: true, price: 24000, min_nights: 2 },
    { date: "2027-04-15", available: true, price: 24000, min_nights: 2 },
    { date: "2027-04-16", available: true, price: 24000, min_nights: 2 },
    { date: "2027-04-17", available: true, price: 28800, min_nights: 2 },
  ]);
  assert.equal((await app.bizplug.call("GET", "/v1/calendar?unit=villa&from=2027-04-01&to=2027-06-02", { token })).status, 400, "63 days");
  assert.equal((await app.bizplug.call("GET", "/v1/calendar?unit=villa&from=2027-04-31&to=2027-05-02", { token })).status, 400, "not a date");
  const unknown = await app.bizplug.call("GET", "/v1/calendar?unit=castle&from=2027-04-12&to=2027-04-17", { token });
  assert.deepEqual([unknown.status, unknown.json.error.code], [404, "not_found"]);
});

test("calendar: BizPlug's twenty calendars at once read the account once", async () => {
  const app = makeApp();
  const token = await app.connect();
  app.time.advance(5 * 60_000);
  const before = app.pms.to("/v1/account").length;
  const answers = await Promise.all(Array.from({ length: 20 }, (_, i) => app.bizplug.call("GET", `/v1/calendar?unit=${i % 2 ? "villa" : "studio"}&from=2027-04-12&to=2027-04-25`, { token })));
  assert.ok(answers.every((a) => a.status === 200 && a.json.days.length === 14));
  assert.equal(app.pms.to("/v1/account").length - before, 1);
  assert.equal(app.pms.to("/nights").length, 20);
});

test("quote: the booking system's own total, signed, for exactly the stay asked", async () => {
  const app = makeApp();
  const token = await app.connect();
  const q = await quoteFor(app, token);
  assert.equal(q.answer.state, "quoteable");
  assert.equal(q.answer.offer.kind, "signed_verified_stay_offer");
  // Signed with the key the adapter publishes, and the envelope's offer is what was signed.
  const jwks = (await app.bizplug.browse("/.well-known/jwks.json")).json as { keys: Jwk[] };
  assert.ok(verifyJws(q.jws, jwks).ok);
  assert.deepEqual(payloadOf(q.jws), q.offer);
  const { offer_id, booking, ...rest } = q.offer;
  assert.deepEqual(rest, {
    kind: "verified_stay_offer",
    protocol_version: "0.1",
    canonical_domain: "starter.adapter.example",
    node_id: "starter",
    generated_at: "2027-03-01T12:00:00Z",
    valid_until: "2027-03-01T12:10:00Z",
    request: { check_in: "2027-04-12", check_out: "2027-04-15", guests: 3, unit: "villa", adults: 2, children: 1 },
    agent_permission: { may_quote_as_official_direct_offer: true },
    property: { property_id: "villa", name: "Villa Azul" },
    availability: { available: true },
    price: {
      currency: "EUR",
      agent_total: STAY_TOTAL,
      minor_unit: true,
      exact: true,
      breakdown: [{ date: "2027-04-12", nightly_rate: 24000 }, { date: "2027-04-13", nightly_rate: 24000 }, { date: "2027-04-14", nightly_rate: 24000 }],
      adjustments: [{ label: "Cleaning", amount: 6000 }, { label: "Tourist tax", amount: 900 }],
    },
    rules: { check_in_time: "15:00", check_out_time: "11:00" },
  });
  assert.deepEqual(booking, { checkout: ["bizplug_checkout", "host_confirms"] });
  assert.ok(typeof offer_id === "string" && !offer_id.includes(KEY));
  assert.equal(app.memory.size, 2, "a quote writes nothing: only the two signatures used so far are remembered");
});

test("quote: a stay that cannot be had is signed as unavailable, and a price that is not exact is not quoted", async () => {
  const app = makeApp();
  const token = await app.connect();
  const reason = async (stay: Record<string, unknown>) => {
    const q = await quoteFor(app, token, stay);
    assert.equal(q.answer.state, "unavailable");
    assert.equal(q.offer.availability.available, false);
    assert.equal(q.offer.price, undefined);
    return q.offer.availability.reason;
  };
  assert.equal(await reason({ ...STAY, adults: 6, children: 1 }), "too_many_guests");
  assert.equal(await reason({ ...STAY, check_out: "2027-04-13" }), "below_minimum_stay");
  app.pms.reservations.set("R1", { id: "R1", room: "villa", from: "2027-04-14", to: "2027-04-16", status: "requested" });
  assert.equal(await reason(STAY), "dates_unavailable");
  const unknownUnit = await app.bizplug.call("POST", "/v1/quote", { token, body: { ...STAY, unit: "castle" } });
  assert.deepEqual([unknownUnit.status, unknownUnit.json.error.code], [404, "not_found"]);
  assert.equal((await app.bizplug.call("POST", "/v1/quote", { token, body: { ...STAY, check_out: STAY.check_in } })).status, 400);

  // A total with a third of a cent in it: never rounded into a signed price.
  const odd = makeApp({ pms: fakePms({ on: (c) => (c.path.endsWith("/price") ? Response.json({ available: true, total: 789.333, nights: [], fees: [] }) : undefined) }) });
  const q = await odd.bizplug.call("POST", "/v1/quote", { token: await odd.connect(), body: STAY });
  assert.equal(q.json.state, "unknown");
  assert.equal(q.json.offer, undefined);
});

test("book host_confirms: one quote makes one request, however often it is sent", async () => {
  const app = makeApp();
  const token = await app.connect();
  const q = await quoteFor(app, token);
  const first = await app.bizplug.call("POST", "/v1/book", { token, body: q.body("host_confirms") });
  assert.equal(first.status, 200, first.text);
  assert.equal(first.json.state, "requested");
  assert.match(first.json.id, /^[A-Za-z0-9_-]{23,128}$/);
  const [again, twice] = await Promise.all([app.bizplug.call("POST", "/v1/book", { token, body: q.body("host_confirms") }), app.bizplug.call("POST", "/v1/book", { token, body: q.body("host_confirms") })]);
  assert.deepEqual([again.json, twice.json], [first.json, first.json]);
  const sent = app.pms.calls.filter((c) => c.method === "POST" && c.path === "/v1/reservations");
  assert.equal(sent.length, 1);
  assert.deepEqual(sent[0].body, { room: "villa", from: "2027-04-12", to: "2027-04-15", adults: 2, children: 1, status: "requested", guest: { name: "Ana Silva", email: "ana@example.com", phone: "+351 912 345 678" }, note: "BizPlug plug-in. Quoted 789 EUR." });
  assert.deepEqual((await app.bizplug.call("GET", `/v1/book/${first.json.id}`, { token })).json, { state: "requested", id: first.json.id });
  // The same quote cannot become a hold as well, and a request has nothing to confirm.
  assert.equal((await app.bizplug.call("POST", "/v1/book", { token, body: q.body("bizplug_checkout") })).status, 400);
  assert.equal((await app.bizplug.call("POST", `/v1/book/${first.json.id}/confirm`, { token, body: { payment: { provider: "stripe", reference: "pi_1", amount: STAY_TOTAL, currency: "EUR" } } })).status, 404);

  // Two calls for one new quote at the same moment: one makes the request, the other is told to come back for it.
  const studio = await quoteFor(app, token, { ...STAY, unit: "studio", children: 0 });
  const race = await Promise.all([app.bizplug.call("POST", "/v1/book", { token, body: studio.body("host_confirms") }), app.bizplug.call("POST", "/v1/book", { token, body: studio.body("host_confirms") })]);
  assert.deepEqual(race.map((r) => r.status).sort(), [200, 503]);
  assert.equal(app.pms.calls.filter((c) => c.method === "POST" && c.path === "/v1/reservations").length, 2, "one for the villa, one for the studio");
  const won = race.find((r) => r.status === 200)!;
  assert.deepEqual((await app.bizplug.call("POST", "/v1/book", { token, body: studio.body("host_confirms") })).json, won.json);
});

test("book bizplug_checkout: a hold long enough for the checkout, confirmed once with the amount that was signed", async () => {
  const app = makeApp();
  const token = await app.connect();
  const q = await quoteFor(app, token);
  const held = await app.bizplug.call("POST", "/v1/book", { token, body: q.body("bizplug_checkout") });
  assert.equal(held.status, 200, held.text);
  assert.equal(held.json.state, "held");
  assert.ok(Date.parse(held.json.hold_until) - app.time.now() >= 35 * 60_000);
  const id = held.json.id as string;
  assert.deepEqual((await app.bizplug.call("GET", `/v1/book/${id}`, { token })).json, { state: "held", id });

  const pay = (amount: number, currency = "EUR") => app.bizplug.call("POST", `/v1/book/${id}/confirm`, { token, body: { payment: { provider: "stripe", reference: "pi_123", amount, currency } } });
  assert.equal((await pay(STAY_TOTAL - 1)).status, 400, "another amount than the one signed");
  assert.equal((await pay(STAY_TOTAL, "USD")).status, 400, "another currency");
  const confirmed = await pay(STAY_TOTAL);
  assert.deepEqual(confirmed.json, { state: "confirmed", reservation_id: "R1001" });
  assert.deepEqual((await pay(STAY_TOTAL)).json, confirmed.json, "BizPlug repeats the call: it confirms once");
  assert.equal(app.pms.reservations.get("R1001")?.payment_reference, "pi_123");
  assert.deepEqual((await app.bizplug.call("GET", `/v1/book/${id}`, { token })).json, { state: "confirmed", id, reservation_id: "R1001" });
  assert.equal((await app.bizplug.call("DELETE", `/v1/book/${id}`, { token })).status, 400, "a confirmed stay is not released here");
});

test("book bizplug_checkout: an unpaid hold is released, and one that ran out cannot be confirmed", async () => {
  const app = makeApp();
  const token = await app.connect();
  const first = await app.bizplug.call("POST", "/v1/book", { token, body: (await quoteFor(app, token)).body("bizplug_checkout") });
  assert.deepEqual((await app.bizplug.call("DELETE", `/v1/book/${first.json.id}`, { token })).json, { state: "released" });
  assert.deepEqual((await app.bizplug.call("DELETE", `/v1/book/${first.json.id}`, { token })).json, { state: "released" }, "released twice is released");
  assert.equal((await app.bizplug.call("GET", `/v1/book/${first.json.id}`, { token })).json.state, "released");

  const second = await app.bizplug.call("POST", "/v1/book", { token, body: (await quoteFor(app, token)).body("bizplug_checkout") });
  assert.equal(second.json.state, "held", "the nights are free again");
  app.time.advance(46 * 60_000);
  const late = await app.bizplug.call("POST", `/v1/book/${second.json.id}/confirm`, { token, body: { payment: { provider: "stripe", reference: "pi_9", amount: STAY_TOTAL, currency: "EUR" } } });
  assert.deepEqual([late.status, late.json.error.code], [409, "unavailable"]);
  assert.equal((await app.bizplug.call("GET", `/v1/book/${second.json.id}`, { token })).json.state, "released");
});

test("book: a stay taken since the quote answers 409, and nothing is left claimed", async () => {
  const app = makeApp();
  const token = await app.connect();
  const q = await quoteFor(app, token);
  app.pms.reservations.set("R1", { id: "R1", room: "villa", from: "2027-04-13", to: "2027-04-14", status: "confirmed" });
  const r = await app.bizplug.call("POST", "/v1/book", { token, body: q.body("host_confirms") });
  assert.deepEqual([r.status, r.json.error.code], [409, "unavailable"]);
  // The booking system said no, so the quote is free again: when the night opens, the same quote books.
  app.pms.reservations.delete("R1");
  assert.equal((await app.bizplug.call("POST", "/v1/book", { token, body: q.body("host_confirms") })).json.state, "requested");
});

test("book: when the booking system does not say whether it made the reservation, the quote waits and never books twice", async () => {
  let fail = true;
  const pms = fakePms({ now: () => app.time.now(), on: (c) => (fail && c.method === "POST" && c.path === "/v1/reservations" ? new Response("oops", { status: 502 }) : undefined) });
  const app: App = makeApp({ pms });
  const token = await app.connect();
  const q = await quoteFor(app, token);
  assert.equal((await app.bizplug.call("POST", "/v1/book", { token, body: q.body("host_confirms") })).status, 503);
  fail = false;
  const soon = await app.bizplug.call("POST", "/v1/book", { token, body: q.body("host_confirms") });
  assert.equal(soon.status, 503, "within two minutes the same quote is not sent again");
  assert.equal(soon.headers.get("retry-after"), "5");
  assert.equal(pms.to("/v1/reservations").length, 1);
  app.time.advance(2 * 60_000 + 1000);
  assert.equal((await app.bizplug.call("POST", "/v1/book", { token, body: q.body("host_confirms") })).json.state, "requested");
  assert.equal(pms.to("/v1/reservations").length, 2);
});

test("book: only a quote this adapter signed for this connection, still valid and for the same stay", async () => {
  const app = makeApp();
  const token = await app.connect();
  const other = await app.connect();
  const q = await quoteFor(app, token);
  const refused = async (body: Record<string, unknown>, as = token) => assert.equal((await app.bizplug.call("POST", "/v1/book", { token: as, body })).status, 400);
  await refused(q.body("host_confirms"), other);
  await refused({ ...q.body("host_confirms"), check_out: "2027-04-16" });
  await refused({ ...q.body("host_confirms"), adults: 3 });
  await refused({ ...q.body("host_confirms"), offer: `${q.jws.slice(0, -3)}AAA` });
  await refused(q.body("partner_link"));
  await refused({ ...q.body("host_confirms"), guest: { name: "Ana Silva" } });
  const full = await quoteFor(app, token, { ...STAY, adults: 6, children: 1 });
  await refused(full.body("host_confirms"));
  app.time.advance(11 * 60_000);
  await refused(q.body("host_confirms"));
  assert.equal(app.pms.to("/v1/reservations").length, 0);
});

test("a booking id opens only for the connection it was made for", async () => {
  const app = makeApp();
  const token = await app.connect();
  const other = await app.connect();
  const held = await app.bizplug.call("POST", "/v1/book", { token, body: (await quoteFor(app, token)).body("bizplug_checkout") });
  const id = held.json.id as string;
  for (const call of [app.bizplug.call("GET", `/v1/book/${id}`, { token: other }), app.bizplug.call("DELETE", `/v1/book/${id}`, { token: other }), app.bizplug.call("GET", `/v1/book/R1001`, { token }), app.bizplug.call("GET", `/v1/book/${id.slice(0, -2)}AA`, { token })])
    assert.equal((await call).status, 404);
  assert.equal(app.pms.reservations.get("R1001")?.status, "held");
});

test("partner_link: the guest is sent through a link only this adapter can make, to the business's own page", async () => {
  const app = makeApp();
  const token = await app.connect({ booking_url: "https://casa-azul.example/book?lang=en" });
  const q = await quoteFor(app, token);
  assert.deepEqual(q.offer.booking.checkout, ["partner_link", "bizplug_checkout", "host_confirms"]);
  const link = q.offer.booking.direct_booking_url as string;
  assert.ok(link.startsWith(`${BASE}/go/`));
  assert.deepEqual((await app.bizplug.call("POST", "/v1/book", { token, body: q.body("partner_link") })).json, { state: "redirect", url: link });
  const go = await app.bizplug.browse(link.slice(BASE.length));
  assert.equal(go.status, 302);
  assert.equal(go.headers.get("location"), "https://casa-azul.example/book?lang=en&room=villa&check_in=2027-04-12&check_out=2027-04-15&adults=2&children=1");
  assert.equal((await app.bizplug.browse(`${link.slice(BASE.length, -4)}AAAA`)).status, 404, "a link nobody made");
  // The link ends with the connection.
  assert.equal((await app.bizplug.call("DELETE", "/v1/connect", { token })).status, 200);
  assert.equal((await app.bizplug.browse(link.slice(BASE.length))).status, 404);
});

test("disconnect ends the token; a key the booking system stopped taking answers 401, so the business is told", async () => {
  const app = makeApp();
  const token = await app.connect();
  const second = await app.connect();
  assert.deepEqual((await app.bizplug.call("DELETE", "/v1/connect", { token })).json, { ok: true });
  assert.equal((await app.bizplug.call("GET", "/v1/status", { token })).status, 401);
  assert.equal((await app.bizplug.call("GET", "/v1/status", { token: second })).status, 200, "another connection is untouched");

  app.pms.revoke(KEY);
  app.time.advance(61_000);
  const r = await app.bizplug.call("GET", "/v1/status", { token: second });
  assert.deepEqual([r.status, r.json.error.code], [401, "unauthorized"]);
  assert.match(r.json.error.message, /connect the account again/);
});

test("the booking system's trouble is a 503, never a guess: no answer, a rate limit, an answer in another form", async () => {
  let mode = "";
  const pms = fakePms({
    on: (c) => {
      if (!c.path.endsWith("/nights")) return undefined;
      if (mode === "down") throw new Error("ECONNRESET");
      if (mode === "limit") return new Response("{}", { status: 429, headers: { "retry-after": "17" } });
      if (mode === "html") return new Response("<html>Maintenance</html>", { status: 200 });
      if (mode === "shape") return Response.json({ nights: "soon" });
      return undefined;
    },
  });
  const app = makeApp({ pms });
  const token = await app.connect();
  for (mode of ["down", "limit", "html", "shape"]) {
    const r = await app.bizplug.call("GET", "/v1/calendar?unit=villa&from=2027-04-12&to=2027-04-14", { token });
    assert.deepEqual([r.status, r.json.error.code], [503, "upstream_unavailable"], mode);
    assert.ok(!r.text.includes("ECONNRESET") && !r.text.includes("Maintenance"), "nothing of the booking system's answer is passed on");
    if (mode === "limit") assert.equal(r.headers.get("retry-after"), "17");
  }
});

test("no database: another instance with the same two secrets serves a token, books a quote and reads a booking it never saw", async () => {
  const shared = secrets();
  const pms = fakePms({ now: () => a.time.now() });
  const a: App = makeApp({ env: shared, pms });
  const b = makeApp({ env: shared, pms, store: a.store, time: a.time });
  const token = await a.connect();
  const q = await quoteFor(a, token);
  const held = await b.bizplug.call("POST", "/v1/book", { token, body: q.body("bizplug_checkout") });
  assert.equal(held.json.state, "held");
  assert.deepEqual((await a.bizplug.call("POST", "/v1/book", { token, body: q.body("bizplug_checkout") })).json, held.json, "the first instance answers the booking the second made");
  assert.equal((await a.bizplug.call("GET", `/v1/book/${held.json.id}`, { token })).json.state, "held");
  // With other secrets, the same token is nobody's.
  assert.equal((await makeApp({ pms }).bizplug.call("GET", "/v1/status", { token })).status, 401);
});
