import { test } from "node:test";
import assert from "node:assert/strict";
import { createPublicKey, verify } from "node:crypto";
import { auth, bizplugSignature, fakeGuesty, makeApp, UNIT } from "./helpers.ts";

const STAY = { unit: UNIT, check_in: "2027-03-12", check_out: "2027-03-15", adults: 2, children: 1 };

test("connect: checks the credentials, keeps only a hash of the token and the secret sealed", async () => {
  const a = makeApp();
  const r = await a.call("POST", "/v1/connect", { fields: { client_id: "cid", client_secret: "csecret", booking_url: "https://book.azul.example/properties/{unit}?checkIn={check_in}&checkOut={check_out}&minOccupancy={guests}" } });
  assert.equal(r.status, 200);
  assert.match(r.json.connection_token, /^gst_/);
  assert.equal(r.json.label, "Guesty: 1 listing");
  const stored = JSON.stringify(await a.store.connectionByTokenHash((await import("node:crypto")).createHash("sha256").update(r.json.connection_token).digest("hex")));
  assert.ok(stored.length > 10);
  assert.ok(!stored.includes("csecret"), "the client secret is sealed");
  assert.ok(!stored.includes(r.json.connection_token), "the connection token is not stored");
  assert.ok(!stored.includes("tok-1"), "Guesty's token is sealed");
});

test("connect: refused credentials and unknown listing ids are a 400; an unsigned connect is a 401", async () => {
  assert.equal((await makeApp(fakeGuesty({ tokenStatus: 401 })).call("POST", "/v1/connect", { fields: { client_id: "x", client_secret: "y" } })).status, 400);
  const r = await makeApp().call("POST", "/v1/connect", { fields: { client_id: "x", client_secret: "y", listing_ids: "aaaaaaaaaaaaaaaaaaaaaaaa" } });
  assert.equal(r.status, 400);
  assert.match(r.json.error.message, /no active listing/);
  const unsigned = await makeApp().call("POST", "/v1/connect", { fields: { client_id: "x", client_secret: "y" } }, { "bizplug-signature": "" });
  assert.equal(unsigned.status, 401);
  assert.equal(unsigned.json.error.code, "unauthorized");
});

test("units: active listings only, plain text, https photos", async () => {
  const a = makeApp();
  const t = await a.connect();
  const r = await a.call("GET", "/v1/units", undefined, auth(t));
  assert.equal(r.status, 200);
  assert.deepEqual(r.json.units, [
    {
      id: UNIT,
      name: "Villa Azul",
      max_guests: 4,
      bedrooms: 2,
      bathrooms: 1.5,
      description: "Two bedrooms above the bay .",
      photos: ["https://assets.guesty.com/image/upload/azul-1.jpg"],
      amenities: ["Wireless Internet", "Pets allowed", "Pool"],
    },
  ]);
});

test("calendar: one day each, minor units, allotment, missing days unavailable, CTA/CTD", async () => {
  const g = fakeGuesty({
    days: (date) =>
      date === "2027-03-03" ? null
      : date === "2027-03-02" ? { date, price: 99.99, currency: "USD", status: "booked", minNights: 3 }
      : date === "2027-03-04" ? { date, price: 150.5, currency: "USD", status: "unavailable", allotment: 2, cta: true }
      : { date, price: 120, currency: "USD", status: "available", minNights: 2, ctd: date === "2027-03-05" },
  });
  const a = makeApp(g);
  const t = await a.connect();
  const r = await a.call("GET", `/v1/calendar?unit=${UNIT}&from=2027-03-01&to=2027-03-05`, undefined, auth(t));
  assert.equal(r.status, 200);
  assert.equal(r.json.currency, "USD");
  assert.equal(r.json.minor_unit, true);
  assert.deepEqual(r.json.days, [
    { date: "2027-03-01", available: true, price: 12000, min_nights: 2 },
    { date: "2027-03-02", available: false, min_nights: 3 },
    { date: "2027-03-03", available: false },
    { date: "2027-03-04", available: true, price: 15050, closed_to_arrival: true },
    { date: "2027-03-05", available: true, price: 12000, min_nights: 2, closed_to_departure: true },
  ]);
  assert.equal((await a.call("GET", `/v1/calendar?unit=${UNIT}&from=2027-03-01&to=2027-05-05`, undefined, auth(t))).status, 400);
  assert.equal((await a.call("GET", `/v1/calendar?unit=aaaaaaaaaaaaaaaaaaaaaaaa&from=2027-03-01&to=2027-03-02`, undefined, auth(t))).json.error.code, "not_found");
});

test("quote: a signed VRP offer, verifiable with the adapter's JWKS", async () => {
  const a = makeApp();
  const t = await a.connect({ booking_url: "https://book.azul.example/stay" });
  const r = await a.call("POST", "/v1/quote", STAY, auth(t));
  assert.equal(r.status, 200);
  assert.equal(r.json.state, "quoteable");
  const env = r.json.offer;
  assert.equal(env.kind, "signed_verified_stay_offer");
  const [h, p, s] = env.signature.jws.split(".");
  const jwks = (await a.call("GET", "/.well-known/jwks.json")).json;
  const header = JSON.parse(Buffer.from(h, "base64url").toString());
  const jwk = jwks.keys.find((k: { kid: string }) => k.kid === header.kid);
  assert.equal(header.alg, "EdDSA");
  assert.ok(verify(null, Buffer.from(`${h}.${p}`), createPublicKey({ key: jwk, format: "jwk" }), Buffer.from(s, "base64url")), "signature verifies");
  const payload = JSON.parse(Buffer.from(p, "base64url").toString());
  assert.deepEqual(payload, env.offer, "the payload is the offer");
  assert.equal(payload.canonical_domain, "guesty.adapter.example");
  assert.equal(payload.node_id, "guesty");
  assert.deepEqual(payload.request, { check_in: "2027-03-12", check_out: "2027-03-15", guests: 3, unit: UNIT, adults: 2, children: 1 });
  assert.ok(Date.parse(payload.valid_until) - Date.parse(payload.generated_at) <= 15 * 60_000);
  assert.match(payload.generated_at, /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z$/);
  assert.match(payload.valid_until, /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z$/);
  assert.deepEqual(payload.price, {
    currency: "USD",
    agent_total: 43912,
    public_total: 43912,
    minor_unit: true,
    exact: true,
    breakdown: [
      { date: "2027-03-12", nightly_rate: 11640 },
      { date: "2027-03-13", nightly_rate: 11640 },
      { date: "2027-03-14", nightly_rate: 11640 },
    ],
    adjustments: [
      { label: "Cleaning fee", amount: 5000 },
      { label: "Local tax", amount: 3992 },
    ],
  });
  assert.deepEqual(payload.rules, { check_in_time: "15:00", check_out_time: "11:00", pets: "allowed" });
  assert.deepEqual(payload.booking.checkout, ["partner_link", "bizplug_checkout", "host_confirms"]);
  assert.match(payload.booking.direct_booking_url, /^https:\/\/guesty\.adapter\.example\/go\/[0-9a-f-]{36}$/);
  assert.equal(payload.agent_permission.may_quote_as_official_direct_offer, true);
  // Guesty was asked to keep its terms.
  const q = a.guesty.calls.find((c) => c.url.endsWith("/v1/quotes"))!.body as Record<string, unknown>;
  assert.equal(q.ignoreTerms, false);
  assert.equal(q.ignoreCalendar, false);
  // The partner link goes to the business's own page with the stay.
  const go = new URL(payload.booking.direct_booking_url);
  const res = await a.handle(new Request(`http://localhost${go.pathname}`));
  assert.equal(res.status, 302);
  assert.equal(res.headers.get("location"), `https://book.azul.example/stay?unit=${UNIT}&check_in=2027-03-12&check_out=2027-03-15&adults=2&children=1&guests=3`);
});

test("quote: a stay the calendar forbids is a signed unavailable, with nearby dates", async () => {
  const g = fakeGuesty({ days: (date) => ({ date, price: 120, currency: "USD", status: date === "2027-03-13" ? "booked" : "available", minNights: 2 }) });
  const a = makeApp(g);
  const t = await a.connect();
  const r = await a.call("POST", "/v1/quote", STAY, auth(t));
  assert.equal(r.json.state, "unavailable");
  assert.equal(r.json.offer.offer.availability.available, false);
  assert.equal(r.json.offer.offer.availability.reason, "dates_unavailable");
  assert.ok(r.json.alternatives.length > 0 && r.json.alternatives.length <= 3);
  for (const alt of r.json.alternatives) assert.ok(alt.check_in > "2027-03-13" || alt.check_out <= "2027-03-13");
  assert.ok(!g.calls.some((c) => c.url.endsWith("/v1/quotes")), "no Guesty quote for a stay the calendar refuses");

  const min = makeApp(fakeGuesty({ days: (date) => ({ date, price: 120, currency: "USD", status: "available", minNights: 5 }) }));
  const t2 = await min.connect();
  assert.equal((await min.call("POST", "/v1/quote", STAY, auth(t2))).json.offer.offer.availability.reason, "below_minimum_stay");
  const cta = makeApp(fakeGuesty({ days: (date) => ({ date, price: 120, currency: "USD", status: "available", cta: date === "2027-03-12" }) }));
  const t3 = await cta.connect();
  assert.equal((await cta.call("POST", "/v1/quote", STAY, auth(t3))).json.offer.offer.availability.reason, "closed_to_arrival");
  const many = makeApp();
  const t4 = await many.connect();
  assert.equal((await many.call("POST", "/v1/quote", { ...STAY, adults: 5 }, auth(t4))).json.offer.offer.availability.reason, "too_many_guests");
});

test("errors: unknown token 401, Guesty 429 is a 503 with Retry-After, bad input 400", async () => {
  const a = makeApp();
  assert.equal((await a.call("GET", "/v1/units", undefined, auth("gst_" + "x".repeat(40)))).status, 401);
  const g = fakeGuesty({ on: (c) => (c.url.includes("/v1/listings") && c.method === "GET" && g.calls.filter((x) => x.url.includes("/v1/listings")).length > 1 ? new Response("{}", { status: 429, headers: { "retry-after": "17" } }) : undefined) });
  const b = makeApp(g);
  const t = await b.connect();
  const r = await b.call("GET", "/v1/status", undefined, auth(t));
  assert.equal(r.status, 503);
  assert.equal(r.json.error.code, "upstream_unavailable");
  assert.equal(r.headers.get("retry-after"), "17");
  const bad = await a.call("POST", "/v1/quote", { ...STAY, check_out: "2027-03-12" }, auth(await a.connect()));
  assert.equal(bad.status, 400);
  assert.deepEqual(Object.keys(bad.json), ["error"]);
  assert.deepEqual(Object.keys(bad.json.error).sort(), ["code", "message"]);
});

test("token: one Guesty token for many calls, coalesced, refreshed 5 minutes early, one retry on a token 401", async () => {
  let reject401 = 0;
  const g = fakeGuesty({ on: (c) => (c.url.includes("/v1/listings") && reject401-- > 0 ? new Response(JSON.stringify({ message: "Unauthorized" }), { status: 401 }) : undefined) });
  const a = makeApp(g);
  const t = await a.connect();
  assert.equal(g.tokenCount(), 1, "connect fetched one token");
  await Promise.all([1, 2, 3, 4, 5].map(() => a.call("GET", `/v1/calendar?unit=${UNIT}&from=2027-03-01&to=2027-03-02`, undefined, auth(t))));
  assert.equal(g.tokenCount(), 1, "the stored token is reused");
  a.advance(86400_000 - 4 * 60_000);
  await Promise.all([1, 2, 3].map(() => a.call("GET", `/v1/calendar?unit=${UNIT}&from=2027-03-01&to=2027-03-02`, undefined, auth(t))));
  assert.equal(g.tokenCount(), 2, "near expiry: one new token for concurrent calls");
  // A token Guesty no longer accepts: one new token and one retry, then not again within 10 minutes.
  a.advance(11 * 60_000);
  reject401 = 1;
  assert.equal((await a.call("GET", "/v1/status", undefined, auth(t))).status, 200);
  assert.equal(g.tokenCount(), 3);
  reject401 = 2;
  const again = await a.call("GET", "/v1/status", undefined, auth(t));
  assert.equal(again.status, 401);
  assert.equal(g.tokenCount(), 3, "no second token within 10 minutes");
});

test("BizPlug signature: replay, wrong body and test mode", async () => {
  const a = makeApp();
  const body = JSON.stringify({ fields: { client_id: "cid", client_secret: "csecret" } });
  const sig = bizplugSignature("POST", "/v1/connect", body);
  const send = (s: string, b = body) => a.handle(new Request("http://localhost/v1/connect", { method: "POST", headers: { "bizplug-signature": s }, body: b }));
  assert.equal((await send(sig)).status, 200);
  assert.equal((await send(sig)).status, 401, "the same jti twice is refused");
  assert.equal((await send(bizplugSignature("POST", "/v1/connect", "{}"))).status, 401, "body hash must match");
  assert.equal((await send(bizplugSignature("POST", "/v1/connect", body, { aud: "https://other.example" }))).status, 401);
  assert.equal((await send("test")).status, 401, "test signatures are off by default");
  const testMode = makeApp(fakeGuesty(), { ADAPTER_TEST_MODE: "on" });
  assert.equal((await testMode.handle(new Request("http://localhost/v1/connect", { method: "POST", headers: { "bizplug-signature": "test" }, body }))).status, 200);
  const { loadConfig } = await import("../src/config.ts");
  assert.throws(() => loadConfig({ ...process.env, ADAPTER_BASE_URL: "https://x.example", ADAPTER_SIGNING_KEY: testMode.cfg.signingKey.export({ format: "pem", type: "pkcs8" }).toString(), CONNECTION_SECRET_KEY: Buffer.alloc(32).toString("base64"), ADAPTER_TEST_MODE: "on", NODE_ENV: "production" }), /refused/);
});

test("book: partner link, host request, and a hold confirmed once and recorded once", async () => {
  const a = makeApp();
  const t = await a.connect({ booking_url: "https://book.azul.example/stay" });
  const quote = async () => (await a.call("POST", "/v1/quote", STAY, auth(t))).json.offer.signature.jws as string;
  const guest = { name: "Ana Maria Silva", email: "ana@example.com" };

  const link = await a.call("POST", "/v1/book", { method: "partner_link", offer: await quote(), ...STAY, guest }, auth(t));
  assert.equal(link.json.state, "redirect");
  assert.match(link.json.url, /^https:\/\/guesty\.adapter\.example\/go\//);

  const req = await a.call("POST", "/v1/book", { method: "host_confirms", offer: await quote(), ...STAY, guest }, auth(t));
  assert.equal(req.json.state, "requested");
  const inquiry = a.guesty.calls.filter((c) => c.url.endsWith("/v1/reservations-v3/quote")).at(-1)!.body as Record<string, unknown>;
  assert.equal(inquiry.status, "inquiry");
  assert.deepEqual(inquiry.guest, { firstName: "Ana", lastName: "Maria Silva", email: "ana@example.com", phones: [] });
  assert.equal((await a.call("GET", `/v1/book/${req.json.id}`, undefined, auth(t))).json.state, "requested");

  const hold = await a.call("POST", "/v1/book", { method: "bizplug_checkout", offer: await quote(), ...STAY, guest }, auth(t));
  assert.equal(hold.json.state, "held");
  assert.equal(Date.parse(hold.json.hold_until) - Date.parse("2027-03-01T12:00:00Z"), 12 * 3600_000, "a 12-hour hold, released by BizPlug");
  assert.match(hold.json.hold_until, /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z$/);
  const reserved = a.guesty.calls.filter((c) => c.url.endsWith("/v1/reservations-v3/quote")).at(-1)!.body as Record<string, unknown>;
  assert.equal(reserved.status, "reserved");
  assert.equal(reserved.reservedUntil, 12);
  const payment = { provider: "stripe", reference: "pi_123", amount: 43912, currency: "USD" };
  assert.equal((await a.call("POST", `/v1/book/${hold.json.id}/confirm`, { payment: { ...payment, amount: 100 } }, auth(t))).status, 400, "only the quoted total");
  const [c1, c2] = await Promise.all([a.call("POST", `/v1/book/${hold.json.id}/confirm`, { payment }, auth(t)), a.call("POST", `/v1/book/${hold.json.id}/confirm`, { payment }, auth(t))]);
  assert.deepEqual(c1.json, { state: "confirmed", reservation_id: "GY-TEST01" });
  assert.deepEqual(c2.json, c1.json);
  assert.equal(a.guesty.calls.filter((c) => c.url.endsWith("/v1/payments/record")).length, 1, "recorded once");
  assert.equal((a.guesty.calls.find((c) => c.url.endsWith("/v1/payments/record"))!.body as { amount: number }).amount, 439.12);
  assert.equal((await a.call("GET", `/v1/book/${hold.json.id}`, undefined, auth(t))).json.state, "confirmed");

  const other = await a.call("POST", "/v1/book", { method: "bizplug_checkout", offer: await quote(), ...STAY, guest }, auth(t));
  assert.deepEqual((await a.call("DELETE", `/v1/book/${other.json.id}`, undefined, auth(t))).json, { state: "released" });
  assert.equal(a.guesty.reservations.get(other.json.id), "canceled");
  assert.equal((await a.call("POST", `/v1/book/${other.json.id}/confirm`, { payment: { ...payment, reference: "pi_456" } }, auth(t))).status, 409, "a released hold cannot be paid");

  // Expired and foreign offers.
  const stale = await quote();
  a.advance(11 * 60_000);
  assert.equal((await a.call("POST", "/v1/book", { method: "host_confirms", offer: stale, ...STAY, guest }, auth(t))).status, 400);
  const b = makeApp();
  const tb = await b.connect();
  assert.equal((await b.call("POST", "/v1/book", { method: "host_confirms", offer: await quote(), ...STAY, guest }, auth(tb))).status, 400, "another adapter's offer");
});

test("quote: a rate plan in another currency than the calendar is unknown, never a total in the wrong money", async () => {
  const a = makeApp(fakeGuesty({ days: (date) => ({ date, price: 100, currency: "EUR", status: "available" }) }));
  const t = await a.connect();
  const r = await a.call("POST", "/v1/quote", STAY, auth(t));
  assert.equal(r.json.state, "unknown");
  assert.equal(r.json.offer, undefined);
});

test("units: unlisted listings are left out", async () => {
  const a = makeApp();
  const t = await a.connect();
  const r = await a.call("GET", "/v1/units", undefined, auth(t));
  assert.deepEqual(r.json.units.map((u: { id: string }) => u.id), [UNIT]);
});

test("/go: only to the saved booking page's host", async () => {
  const a = makeApp();
  assert.equal((await a.call("POST", "/v1/connect", { fields: { client_id: "c", client_secret: "s", booking_url: "https://{unit}.book.example/x" } })).status, 400, "no placeholder in the host");
  const t = await a.connect({ booking_url: "https://book.azul.example/stay" });
  const q = (await a.call("POST", "/v1/quote", STAY, auth(t))).json.offer.offer;
  const go = new URL(q.booking.direct_booking_url).pathname;
  assert.equal((await a.handle(new Request(`http://localhost${go}`))).status, 302);
  const o = (await a.store.offer(q.offer_id))!;
  await a.store.putOffer({ ...o, bookingUrl: "https://evil.example/phish" });
  assert.equal((await a.handle(new Request(`http://localhost${go}`))).status, 404, "a stored URL on another host is refused");
  await a.store.putOffer(o);
  await a.call("DELETE", "/v1/connect", undefined, auth(t));
  assert.equal((await a.handle(new Request(`http://localhost${go}`))).status, 404, "after disconnecting, the link is dead");
});

test("confirm: two instances on one store record the payment once", async () => {
  const a = makeApp();
  const t = await a.connect();
  const guest = { name: "Ana Silva", email: "ana@example.com" };
  const jws = (await a.call("POST", "/v1/quote", STAY, auth(t))).json.offer.signature.jws;
  const hold = await a.call("POST", "/v1/book", { method: "bizplug_checkout", offer: jws, ...STAY, guest }, auth(t));
  const payment = { provider: "stripe", reference: "pi_twin", amount: 43912, currency: "USD" };
  const other = a.twin();
  const text = JSON.stringify({ payment });
  const path = `/v1/book/${hold.json.id}/confirm`;
  const viaTwin = () => other(new Request(`http://localhost${path}`, { method: "POST", headers: { authorization: `Bearer ${t}`, "bizplug-signature": bizplugSignature("POST", path, text, {}, a.clock()) }, body: text }));
  const [x, y] = await Promise.all([a.call("POST", path, { payment }, auth(t)), viaTwin()]);
  const statuses = [x.status, y.status].sort();
  assert.ok(statuses[0] === 200, "one of them confirms");
  assert.ok(statuses[1] === 200 || statuses[1] === 503, "the other confirms too or is told to ask again");
  assert.equal(a.guesty.calls.filter((c) => c.url.endsWith("/v1/payments/record")).length, 1, "recorded once");
  const retry = await viaTwin();
  assert.equal(retry.status, 200);
  assert.equal((await retry.json()).state, "confirmed");
  assert.equal(a.guesty.calls.filter((c) => c.url.endsWith("/v1/payments/record")).length, 1, "still once");
});
