import { test } from "node:test";
import assert from "node:assert/strict";
import { createHash, createPublicKey, randomBytes, randomUUID, verify } from "node:crypto";
import { loadConfig } from "../src/config.ts";
import { auth, bizplugSignature, day, fakeHospitable, fixture, makeApp, NO_CAPACITY, PAT, payloadOf, secrets, taken, UNIT, UNLISTED } from "./helpers.ts";

const STAY = { unit: UNIT, check_in: "2027-03-12", check_out: "2027-03-15", adults: 2, children: 1 };
const sha = (s: string) => createHash("sha256").update(s).digest("hex");
const GO = /^https:\/\/hospitable\.adapter\.example\/go\/[A-Za-z0-9_-]{40,}$/;

test("connect: checks the token with Hospitable and keeps nothing; the connection is the token, with the access token sealed in it", async () => {
  const a = makeApp();
  const r = await a.call("POST", "/v1/connect", { fields: { access_token: PAT } });
  assert.equal(r.status, 200);
  const token = r.json.connection_token as string;
  assert.match(token, /^hsp_[\w-]{40,}$/);
  assert.ok(token.length <= 2048);
  assert.equal(r.json.label, "Hospitable: 1 property");
  assert.equal(a.hospitable.to("/v2/properties")[0].auth, `Bearer ${PAT}`);
  // Nothing was written for the connection: no record, no access token, no connection token and no hash of one.
  assert.deepEqual(a.watched.keys(), []);
  const stored = a.watched.text();
  assert.ok(!stored.includes(PAT), "the access token is not stored");
  assert.ok(!stored.includes(token) && !stored.includes(sha(token)), "the connection token is not stored, nor a hash of it");
  // The access token is sealed in the token: not readable as text or as base64.
  assert.ok(!token.includes(PAT) && !token.includes(Buffer.from(PAT).toString("base64url")) && !Buffer.from(token.slice(4), "base64url").includes(PAT));
  // Connected at once: there is no step after this one.
  assert.equal((await a.call("GET", "/v1/status", undefined, auth(token))).status, 200);
});

test("connect: a refused token, an unknown property and an account with nothing to offer are a 400 and keep nothing; unsigned is a 401", async () => {
  const a = makeApp();
  const refused = await a.call("POST", "/v1/connect", { fields: { access_token: "pat-bad" } });
  assert.equal(refused.status, 400);
  assert.match(refused.json.error.message, /refused this access/);
  const unknown = await a.call("POST", "/v1/connect", { fields: { access_token: PAT, property_ids: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa" } });
  assert.equal(unknown.status, 400);
  assert.match(unknown.json.error.message, /no property/);
  assert.equal((await a.call("POST", "/v1/connect", { fields: { access_token: PAT, property_ids: "not-a-uuid" } })).status, 400);
  assert.equal((await a.call("POST", "/v1/connect", { fields: { access_token: PAT, property_ids: NO_CAPACITY } })).status, 400, "a chosen property without a capacity cannot be offered");
  assert.equal((await a.call("POST", "/v1/connect", { fields: {} })).status, 400);
  assert.equal((await a.call("POST", "/v1/connect", { fields: [] })).status, 400);
  assert.equal((await a.call("POST", "/v1/connect", { nothing: 1 })).status, 400);
  const empty = makeApp(fakeHospitable({ properties: [] }));
  assert.match((await empty.call("POST", "/v1/connect", { fields: { access_token: PAT } })).json.error.message, /no listed property/);
  const scope = makeApp(fakeHospitable({ on: (c) => (c.url.includes("/v2/properties") ? new Response(JSON.stringify({ status_code: "403", reason_phrase: "This action is unauthorized." }), { status: 403 }) : undefined) }));
  assert.match((await scope.call("POST", "/v1/connect", { fields: { access_token: PAT } })).json.error.message, /property:read/);
  const unsigned = await a.call("POST", "/v1/connect", { fields: { access_token: PAT } }, { "bizplug-signature": "" });
  assert.equal(unsigned.status, 401);
  assert.equal(unsigned.json.error.code, "unauthorized");
  for (const app of [a, empty, scope]) assert.deepEqual(app.watched.keys(), [], "nothing is left behind");
});

test("a connection is kept nowhere: the token carries it sealed, and any instance of the deployment opens it", async () => {
  const hospitable = fakeHospitable();
  const deployment = secrets();
  const a = makeApp(hospitable, deployment);
  const token = await a.connect({ property_ids: `${UNLISTED}, ${UNIT}` });
  // Nothing was written for the connection: no record, no access token, no token.
  assert.deepEqual(a.watched.keys(), []);
  // Nothing in the token can be read without the adapter's secret key.
  const inside = Buffer.from(token.slice(4), "base64url").toString("latin1");
  for (const text of [PAT, UNIT, UNLISTED, "propertyIds"]) assert.ok(!token.includes(text) && !inside.includes(text), text);
  // Another instance of the same deployment, with its own memory and its own store, serves the token at once.
  const b = makeApp(hospitable, deployment);
  assert.deepEqual((await b.call("GET", "/v1/units", undefined, auth(token))).json.units.map((u: { id: string }) => u.id), [UNLISTED, UNIT]);
  assert.deepEqual(b.watched.keys(), []);
  // Another deployment (another secret key) does not, and neither does a token with one character changed.
  const stranger = makeApp(hospitable);
  assert.equal((await stranger.call("GET", "/v1/units", undefined, auth(token))).status, 401);
  const last = token.at(-1) === "A" ? "B" : "A";
  assert.equal((await a.call("GET", "/v1/units", undefined, auth(token.slice(0, -1) + last))).status, 401);
  assert.equal((await a.call("GET", "/v1/units", undefined, auth(`ldg_${token.slice(4)}`))).status, 401);
  // A token nobody received leaves nothing to clean up: there is no record of it.
  await a.connect();
  assert.deepEqual(a.watched.keys(), []);
});

test("a long access token and many chosen properties: what does not fit in a connection token is refused with what to do", async () => {
  // A token is at most 2,048 characters (stay/1). Text like a real access token's: it does not get shorter when packed.
  const noise = (n: number) => randomBytes(n).toString("base64url").slice(0, n);
  const one = fixture("properties.json").data[0];
  const ids = Array.from({ length: 50 }, () => randomUUID());
  const long = noise(1100);
  const longest = noise(1700);
  const whole = noise(4096);
  const app = makeApp(fakeHospitable({ properties: ids.map((id, i) => ({ ...one, id, public_name: `Home ${i}` })), validTokens: [long, longest, whole] }));
  const connect = (access_token: string, chosen = 0) => app.call("POST", "/v1/connect", { fields: { access_token, ...(chosen ? { property_ids: ids.slice(0, chosen).join(",") } : {}) } });
  const some = await connect(long, 15);
  assert.equal(some.status, 200);
  assert.ok(some.json.connection_token.length <= 2048);
  assert.equal((await app.call("GET", "/v1/units", undefined, auth(some.json.connection_token))).json.units.length, 15);
  const all = await connect(long, 50);
  assert.equal(all.status, 400);
  assert.match(all.json.error.message, /do not fit in a connection token: give fewer ids/);
  // Without a list, every listed property is offered, and a much longer access token fits.
  const listed = await connect(longest);
  assert.equal(listed.status, 200);
  assert.ok(listed.json.connection_token.length <= 2048);
  assert.equal((await app.call("GET", "/v1/units", undefined, auth(listed.json.connection_token))).json.units.length, 50);
  assert.match((await connect(whole)).json.error.message, /do not fit in a connection token/);
  assert.match((await connect(noise(4097))).json.error.message, /access token is required/);
  assert.deepEqual(app.watched.keys(), []);
});

test("disconnect revokes the token, on every instance that shares the store", async () => {
  const hospitable = fakeHospitable();
  const deployment = secrets();
  const a = makeApp(hospitable, deployment);
  const b = makeApp(hospitable, deployment, undefined, { store: a.store });
  const t = await a.connect();
  assert.equal((await b.call("GET", "/v1/status", undefined, auth(t))).status, 200);
  assert.deepEqual((await a.call("DELETE", "/v1/connect", undefined, auth(t))).json, { ok: true });
  assert.equal((await a.call("GET", "/v1/status", undefined, auth(t))).status, 401);
  // The other instance saw the connection work a moment ago: it asks the store again within a minute.
  b.advance(61_000);
  assert.equal((await b.call("GET", "/v1/status", undefined, auth(t))).status, 401);
  // All that is kept of the connection is that it ended: its id, never its access token.
  assert.deepEqual(a.watched.keys().map((k) => k.replace(/:.*/, "")), ["revoked"]);
  assert.ok(!a.watched.text().includes(PAT) && !a.watched.text().includes(t));
  // Another connection of the same account is not touched.
  const other = await a.connect();
  assert.equal((await b.call("GET", "/v1/status", undefined, auth(other))).status, 200);
});

test("units: listed properties with a capacity only, plain text, https photo; chosen ids replace the listed rule", async () => {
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
      photos: ["https://assets.hospitable.example/azul-1.jpg"],
      amenities: ["wifi", "air conditioning", "pool"],
    },
  ]);
  const chosen = await a.connect({ property_ids: `${UNLISTED}, ${UNIT}` });
  const both = await a.call("GET", "/v1/units", undefined, auth(chosen));
  assert.deepEqual(both.json.units.map((u: { id: string }) => u.id), [UNLISTED, UNIT], "by name: Old Barn, Villa Azul");
  assert.deepEqual(both.json.units[0], { id: UNLISTED, name: "Old Barn", max_guests: 2, bedrooms: 1, bathrooms: 1 }, "no http photo, no empty text");
  assert.deepEqual((await a.call("GET", "/v1/status", undefined, auth(chosen))).json, { ok: true, label: "Hospitable: 2 properties", units: 2, billing: { state: "free" } });
});

test("units: every page of properties is read, and at most 50 are offered", async () => {
  const one = fixture("properties.json").data[0];
  const many = Array.from({ length: 150 }, (_, i) => ({ ...one, id: `00000000-0000-4000-8000-${String(i).padStart(12, "0")}`, public_name: `Home ${String(i).padStart(3, "0")}` }));
  const a = makeApp(fakeHospitable({ properties: many }));
  const r = await a.call("POST", "/v1/connect", { fields: { access_token: PAT } });
  assert.equal(r.json.label, "Hospitable: 50 properties (first 50 offered)");
  assert.equal(a.hospitable.to("/v2/properties?").length, 2, "two pages of 100");
  const units = (await a.call("GET", "/v1/units", undefined, auth(r.json.connection_token))).json.units;
  assert.equal(units.length, 50);
  assert.equal(units[0].name, "Home 000");
});

test("calendar: one day each, in order; only days Hospitable calls available; missing days unavailable; restrictions", async () => {
  const g = fakeHospitable({
    days: (date) =>
      date === "2027-03-03" ? null
      : date === "2027-03-02" ? day(date, { ...taken, min_stay: 3, price: { amount: 9999, formatted: "$99.99", currency: "USD" } })
      : date === "2027-03-04" ? day(date, { price: { amount: 15050, formatted: "$150.50", currency: "USD" }, closed_for_checkin: true, min_stay: 0 })
      : date === "2027-03-06" ? day(date, { price: { amount: 100, formatted: "€1.00", currency: "EUR" } })
      : date === "2027-03-07" ? day(date, { status: { reason: "BLOCKED", source_type: "USER", source: null } })
      : day(date, { closed_for_checkout: date === "2027-03-05" }),
  });
  const a = makeApp(g);
  const t = await a.connect();
  const r = await a.call("GET", `/v1/calendar?unit=${UNIT}&from=2027-03-01&to=2027-03-07`, undefined, auth(t));
  assert.equal(r.status, 200);
  assert.equal(r.json.unit, UNIT);
  assert.equal(r.json.currency, "USD");
  assert.equal(r.json.minor_unit, true);
  assert.deepEqual(r.json.days, [
    { date: "2027-03-01", available: true, price: 12000, min_nights: 2 },
    { date: "2027-03-02", available: false, min_nights: 3 },
    { date: "2027-03-03", available: false },
    { date: "2027-03-04", available: true, price: 15050, closed_to_arrival: true },
    { date: "2027-03-05", available: true, price: 12000, min_nights: 2, closed_to_departure: true },
    { date: "2027-03-06", available: true, min_nights: 2 },
    { date: "2027-03-07", available: false, min_nights: 2 },
  ]);
  assert.equal(g.to("/calendar").at(-1)!.url, `https://public.api.hospitable.com/v2/properties/${UNIT}/calendar?start_date=2027-03-01&end_date=2027-03-07`);
  assert.equal((await a.call("GET", `/v1/calendar?unit=${UNIT}&from=2027-03-01&to=2027-05-01`, undefined, auth(t))).status, 200, "62 days");
  assert.equal((await a.call("GET", `/v1/calendar?unit=${UNIT}&from=2027-03-01&to=2027-05-02`, undefined, auth(t))).status, 400, "63 days");
  assert.equal((await a.call("GET", `/v1/calendar?unit=${UNIT}&from=2027-03-05&to=2027-03-01`, undefined, auth(t))).status, 400);
  assert.equal((await a.call("GET", `/v1/calendar?unit=${UNIT}&from=2027-02-30&to=2027-03-01`, undefined, auth(t))).status, 400);
  assert.equal((await a.call("GET", `/v1/calendar?unit=${UNLISTED}&from=2027-03-01&to=2027-03-02`, undefined, auth(t))).json.error.code, "not_found", "a property this connection does not offer");
});

test("calendar: a price is passed on only in a currency every runtime counts alike", async () => {
  const price = (amount: number, currency: string) => ({ price: { amount, formatted: "", currency } });
  const jpy = makeApp(fakeHospitable({ days: (d) => day(d, price(50000, "JPY")) }));
  assert.equal((await jpy.call("GET", `/v1/calendar?unit=${UNIT}&from=2027-03-01&to=2027-03-01`, undefined, auth(await jpy.connect()))).json.days[0].price, 50000);
  const kwd = makeApp(fakeHospitable({ days: (d) => day(d, price(45500, "KWD")) }));
  assert.equal((await kwd.call("GET", `/v1/calendar?unit=${UNIT}&from=2027-03-01&to=2027-03-01`, undefined, auth(await kwd.connect()))).json.days[0].price, 45500);
  // Currencies whose digits differ between ISO 4217 and Intl, or between Node releases, are never priced: the day is
  // open, without a price, and a quote in them is unknown.
  for (const currency of ["IQD", "HUF", "IDR", "COP", "PKR", "RSD"]) {
    const app = makeApp(fakeHospitable({ days: (d) => day(d, price(15000000, currency)) }));
    const r = await app.call("GET", `/v1/calendar?unit=${UNIT}&from=2027-03-01&to=2027-03-01`, undefined, auth(await app.connect()));
    assert.equal(r.json.currency, currency);
    assert.deepEqual(r.json.days, [{ date: "2027-03-01", available: true, min_nights: 2 }], currency);
  }
  const free = makeApp(fakeHospitable({ days: (d) => day(d, price(0, "USD")) }));
  assert.equal((await free.call("GET", `/v1/calendar?unit=${UNIT}&from=2027-03-01&to=2027-03-01`, undefined, auth(await free.connect()))).json.days[0].price, undefined, "a price of 0 is no price");
});

test("quote: a signed VRP offer with Hospitable's own total, verifiable with the adapter's JWKS", async () => {
  const a = makeApp();
  const t = await a.connect();
  const r = await a.call("POST", "/v1/quote", STAY, auth(t));
  assert.equal(r.status, 200);
  assert.equal(r.json.state, "quoteable");
  assert.deepEqual(Object.keys(r.json), ["state", "offer"]);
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
  assert.equal(payload.kind, "verified_stay_offer");
  assert.equal(payload.canonical_domain, "hospitable.adapter.example");
  assert.equal(payload.node_id, "hospitable");
  assert.deepEqual(payload.request, { check_in: "2027-03-12", check_out: "2027-03-15", guests: 3, unit: UNIT, adults: 2, children: 1 });
  assert.equal(Date.parse(payload.valid_until) - Date.parse(payload.generated_at), 10 * 60_000);
  assert.match(payload.generated_at, /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z$/);
  assert.match(payload.valid_until, /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z$/);
  assert.deepEqual(payload.availability, { available: true });
  assert.deepEqual(payload.price, {
    currency: "USD",
    agent_total: 42912,
    minor_unit: true,
    exact: true,
    adjustments: [
      { label: "Cleaning fee", amount: 5000 },
      { label: "Promo code (1234)", amount: -1000 },
      { label: "Lodging taxes", amount: 3992 },
    ],
  });
  assert.deepEqual(payload.rules, { check_in_time: "15:00", check_out_time: "11:00" }, "pets are not quoted, so 'allowed' is not said");
  assert.deepEqual(payload.booking.checkout, ["partner_link"]);
  assert.match(payload.booking.direct_booking_url, GO);
  assert.equal(payload.agent_permission.may_quote_as_official_direct_offer, true);
  // Hospitable was asked for exactly this stay, with no guest details.
  const q = a.hospitable.to("/quote")[0];
  assert.equal(q.url, `https://public.api.hospitable.com/v2/properties/${UNIT}/quote`);
  assert.deepEqual(q.body, { checkin_date: "2027-03-12", checkout_date: "2027-03-15", guests: { adults: 2, children: 1 } });
  // The partner link goes to Hospitable's own booking flow for this quote.
  const res = await a.browse(new URL(payload.booking.direct_booking_url).pathname);
  assert.equal(res.status, 302);
  assert.equal(res.location, fixture("quote.json").data.booking_url);
});

test("a quote is kept nowhere: the store holds nothing of the stay, the price or the link, and any instance books it or forwards the guest", async () => {
  const hospitable = fakeHospitable();
  const deployment = secrets();
  const a = makeApp(hospitable, deployment);
  const t = await a.connect();
  const quoted = (await a.call("POST", "/v1/quote", STAY, auth(t))).json.offer;
  const offer = quoted.offer;
  // Only the used request signatures were written, and they say nothing.
  assert.deepEqual(a.watched.keys(), []);
  const stored = a.watched.text();
  const quote = fixture("quote.json").data;
  for (const text of [STAY.check_in, STAY.check_out, UNIT, "42912", quote.quote_id, "booking.hospitable.com", offer.offer_id, PAT]) assert.ok(!stored.includes(text), `${text} is not in the store`);
  for (const [key, value] of a.watched.kept) assert.ok(/^hospitable:jti:[A-Za-z0-9_-]{43}$/.test(key) && value === "1", key);
  // The offer's id and the link say nothing either: Hospitable's quote id and link travel sealed.
  for (const text of [quote.quote_id, "booking.hospitable.com", "hospitable.com", UNIT]) {
    assert.ok(!offer.offer_id.includes(text), text);
    assert.ok(!new URL(offer.booking.direct_booking_url).pathname.includes(text), text);
  }
  // A second instance of the deployment, which never saw the quote and shares no store, books it and forwards the guest.
  const b = makeApp(hospitable, deployment);
  const booked = await b.call("POST", "/v1/book", { method: "partner_link", offer: quoted.signature.jws, ...STAY }, auth(t));
  assert.deepEqual(booked.json, { state: "redirect", url: offer.booking.direct_booking_url });
  assert.equal((await b.browse(offer.booking.direct_booking_url)).location, quote.booking_url);
  assert.deepEqual(b.watched.keys(), []);
});

test("quote: a stay the calendar forbids is a signed unavailable with nearby dates, and Hospitable is not asked to quote", async () => {
  const g = fakeHospitable({ days: (date) => day(date, date === "2027-03-13" ? taken : {}) });
  const a = makeApp(g);
  const t = await a.connect();
  const r = await a.call("POST", "/v1/quote", STAY, auth(t));
  assert.equal(r.json.state, "unavailable");
  assert.equal(r.json.offer.offer.availability.available, false);
  assert.equal(r.json.offer.offer.availability.reason, "dates_unavailable");
  assert.equal(r.json.offer.offer.price, undefined);
  assert.equal(r.json.offer.offer.booking.direct_booking_url, undefined);
  assert.ok(r.json.alternatives.length > 0 && r.json.alternatives.length <= 3);
  for (const alt of r.json.alternatives) {
    assert.ok(alt.check_in > "2027-03-13" || alt.check_out <= "2027-03-13");
    assert.ok(alt.check_in >= "2027-03-01", "never in the past");
  }
  assert.equal(g.to("/quote").length, 0);

  const reason = async (days: (d: string) => Record<string, unknown>, stay = STAY) => {
    const app = makeApp(fakeHospitable({ days }));
    return (await app.call("POST", "/v1/quote", stay, auth(await app.connect()))).json.offer.offer.availability.reason;
  };
  assert.equal(await reason((d) => day(d, { min_stay: 5 })), "below_minimum_stay");
  assert.equal(await reason((d) => day(d, { closed_for_checkin: d === "2027-03-12" })), "closed_to_arrival");
  assert.equal(await reason((d) => day(d, { closed_for_checkout: d === "2027-03-15" })), "closed_to_departure");
  assert.equal(await reason((d) => day(d), { ...STAY, adults: 4 }), "too_many_guests");
  // The day of departure may be taken by the next guest: only the nights must be free.
  const next = makeApp(fakeHospitable({ days: (d) => day(d, d === "2027-03-15" ? taken : {}) }));
  assert.equal((await next.call("POST", "/v1/quote", STAY, auth(await next.connect()))).json.state, "quoteable");
});

test("quote: anything but Hospitable's documented quote is unknown, never a guessed price or a guessed 'taken'", async () => {
  const base = () => structuredClone(fixture("quote.json"));
  const state = async (opts: Parameters<typeof fakeHospitable>[0], env: Record<string, string> = {}) => {
    const a = makeApp(fakeHospitable(opts), env);
    const r = await a.call("POST", "/v1/quote", STAY, auth(await a.connect()));
    assert.equal(r.status, 200);
    assert.equal(r.json.offer, undefined);
    assert.deepEqual(Object.keys(r.json), ["state", "reason"]);
    return `${r.json.state}: ${r.json.reason}`;
  };
  for (const status of [400, 403, 404, 422]) assert.equal(await state({ quoteStatus: status }), `unknown: Hospitable did not quote this stay (${status}).`);
  const edit = (f: (q: ReturnType<typeof base>) => void) => {
    const q = base();
    f(q);
    return { quote: q };
  };
  assert.match(await state(edit((q) => (q.data.financials.totals.total[0].amount = 42913))), /not the documented sum/);
  assert.match(await state(edit((q) => delete q.data.financials.totals.total)), /no total/);
  assert.match(await state(edit((q) => q.data.financials.totals.total.push({ amount: 1 }))), /no total/, "two totals: which one is it?");
  assert.match(await state(edit((q) => (q.data.financials.totals.total[0].amount = 429.12))), /no total/, "not an integer");
  assert.match(await state(edit((q) => (q.data.financials.fees[0].amount = "5000"))), /without a usable amount/);
  assert.match(await state(edit((q) => (q.data.currency = "usd"))), /no currency/);
  assert.match(await state(edit((q) => delete q.data.quote_id)), /no quote id/);
  assert.match(await state({ quote: { data: null } }), /no quote/);
  assert.match(await state(edit((q) => (q.data.currency = "EUR"))), /quoted in EUR, the calendar is in USD/);
  assert.match(await state(edit((q) => (q.data.booking_url = "https://stays.example/book/1"))), /no booking link/);
  assert.match(await state(edit((q) => (q.data.booking_url = "http://booking.hospitable.com/book/1"))), /no booking link/);
  assert.match(await state(edit((q) => delete q.data.booking_url)), /no booking link/);
});

test("quote: totals written as single objects are read; a host named in HOSPITABLE_BOOKING_HOSTS is forwarded to", async () => {
  const q = structuredClone(fixture("quote.json"));
  for (const k of Object.keys(q.data.financials.totals)) q.data.financials.totals[k] = q.data.financials.totals[k][0];
  q.data.financials.discounts = [{ amount: 1000, label: "" }];
  q.data.booking_url = "https://stays.example/book/1";
  const a = makeApp(fakeHospitable({ quote: q }), { HOSPITABLE_BOOKING_HOSTS: "booking.hospitable.com, stays.example" });
  const r = await a.call("POST", "/v1/quote", STAY, auth(await a.connect()));
  assert.equal(r.json.state, "quoteable");
  assert.equal(r.json.offer.offer.price.agent_total, 42912);
  assert.deepEqual(r.json.offer.offer.price.adjustments[1], { label: "Discount", amount: -1000 }, "a discount lowers the total whichever sign it has");
  assert.equal((await a.browse(new URL(r.json.offer.offer.booking.direct_booking_url).pathname)).location, "https://stays.example/book/1");
});

test("errors: unknown token 401, Hospitable 429 is a 503 with Retry-After, 5xx a 503, bad input 400", async () => {
  const a = makeApp();
  assert.equal((await a.call("GET", "/v1/units", undefined, auth("hsp_" + "x".repeat(40)))).status, 401);
  assert.equal((await a.call("GET", "/v1/units")).status, 401);
  let fail = 0;
  const g = fakeHospitable({ on: (c) => (fail && c.url.includes("/v2/properties") ? new Response("{}", { status: fail, headers: fail === 429 ? { "retry-after": "17" } : {} }) : undefined) });
  const b = makeApp(g);
  const t = await b.connect();
  fail = 429;
  const r = await b.call("GET", "/v1/status", undefined, auth(t));
  assert.equal(r.status, 503);
  assert.equal(r.json.error.code, "upstream_unavailable");
  assert.equal(r.headers.get("retry-after"), "17");
  fail = 500;
  assert.equal((await b.call("GET", "/v1/status", undefined, auth(t))).status, 503);
  fail = 0;
  const token = await a.connect();
  const bad = await a.call("POST", "/v1/quote", { ...STAY, check_out: "2027-03-12" }, auth(token));
  assert.equal(bad.status, 400);
  assert.deepEqual(Object.keys(bad.json), ["error"]);
  assert.deepEqual(Object.keys(bad.json.error).sort(), ["code", "message"]);
  assert.equal((await a.call("POST", "/v1/quote", { ...STAY, adults: 0 }, auth(token))).status, 400);
  assert.equal((await a.call("POST", "/v1/quote", { ...STAY, children: 1.5 }, auth(token))).status, 400);
  assert.equal((await a.call("POST", "/v1/quote", { ...STAY, check_in: "2027-02-01", check_out: "2027-02-03" }, auth(token))).status, 400, "in the past");
  assert.equal((await a.call("POST", "/v1/quote", { ...STAY, unit: "nope" }, auth(token))).status, 404);
  assert.equal((await a.call("POST", "/v1/quote", { ...STAY, unit: "../x" }, auth(token))).status, 400);
  assert.equal((await a.call("GET", "/v1/nothing", undefined, auth(token))).status, 404);
  assert.equal((await a.call("GET", "/elsewhere")).status, 404);
  const notJson = await a.handle(new Request("http://localhost/v1/quote", { method: "POST", headers: auth(token), body: "{" }));
  assert.equal(notJson.status, 400);
});

test("a Personal Access Token Hospitable no longer accepts is a 401 that asks to reconnect, after one retry", async () => {
  const a = makeApp();
  const t = await a.connect();
  a.hospitable.revoke(PAT);
  a.advance(6 * 60_000);
  const before = a.hospitable.to("/v2/properties").length;
  const r = await a.call("GET", "/v1/status", undefined, auth(t));
  assert.equal(r.status, 401);
  assert.equal(r.json.error.code, "unauthorized");
  assert.match(r.json.error.message, /connect the Hospitable account again/);
  assert.equal(a.hospitable.to("/v2/properties").length - before, 1, "a token that cannot be renewed is not tried twice");
});

test("BizPlug signature: replay, wrong body, audience, listing, type, key and test mode", async () => {
  const a = makeApp();
  const body = JSON.stringify({ fields: { access_token: PAT } });
  const send = (s: string, b = body) => a.handle(new Request("http://localhost/v1/connect", { method: "POST", headers: { "bizplug-signature": s }, body: b }));
  const sig = bizplugSignature("POST", "/v1/connect", body);
  assert.equal((await send(sig)).status, 200);
  assert.equal((await send(sig)).status, 401, "the same jti twice is refused");
  assert.equal((await send(bizplugSignature("POST", "/v1/connect", "{}"))).status, 401, "body hash must match");
  assert.equal((await send(bizplugSignature("POST", "/v1/connect", body, { aud: "https://other.example" }))).status, 401);
  assert.equal((await send(bizplugSignature("POST", "/v1/connect", body, { listing: "guesty" }))).status, 401, "signed for another listing");
  assert.equal((await send(bizplugSignature("GET", "/v1/connect", body))).status, 401, "method");
  assert.equal((await send(bizplugSignature("POST", "/v1/connect/token", body))).status, 401, "URL");
  assert.equal((await send(bizplugSignature("POST", "/v1/connect", body, {}, Date.parse("2027-03-01T11:58:00Z")))).status, 401, "expired");
  assert.equal((await send(bizplugSignature("POST", "/v1/connect", body, {}, undefined, { typ: "bizplug-connect+jwt" }))).status, 401, "a connect state is not a request signature");
  assert.equal((await send(bizplugSignature("POST", "/v1/connect", body, {}, undefined, { typ: "" }))).status, 401, "no typ");
  assert.equal((await send(bizplugSignature("POST", "/v1/connect", body, {}, undefined, { byStranger: true }))).status, 401, "not BizPlug's key");
  const why = async (s: string) => (await (await send(s)).json()).error.message.replace(/^.*refused: |\.$/g, "");
  assert.equal(await why(bizplugSignature("POST", "/v1/connect", body, { iss: "https://evil.example" })), "iss");
  assert.equal(await why(bizplugSignature("POST", "/v1/connect", body, { iat: Math.floor(Date.parse("2027-03-01T12:02:00Z") / 1000), exp: Math.floor(Date.parse("2027-03-01T12:03:00Z") / 1000) })), "iat");
  assert.equal(await why(bizplugSignature("POST", "/v1/connect", body, { exp: Math.floor(Date.parse("2027-03-01T13:00:00Z") / 1000) })), "lifetime", "a signature that would outlive the memory of its jti");
  assert.equal(await why(bizplugSignature("POST", "/v1/connect", body, { jti: "short" })), "jti");
  assert.equal(await why(bizplugSignature("POST", "/v1/connect", body, { aud: "https://other.example" })), "aud");
  assert.equal(await why(sig), "replayed");
  assert.equal((await send(bizplugSignature("POST", "/v1/connect", body, { aud: "https://hospitable.adapter.example/" }))).status, 200, "base_url written with a closing slash");
  for (const malformed of ["bnVsbA.e30.AA", "e30.bnVsbA.AA", "a.b", "....", "ey.ey.ey"]) assert.equal((await send(malformed)).status, 401, `malformed: ${malformed}`);
  assert.equal((await send("test")).status, 401, "test signatures are off by default");
  assert.throws(() => makeApp(fakeHospitable(), { ADAPTER_TEST_MODE: "on" }), /refused/, "not on a public address, whatever NODE_ENV says");
  const testMode = makeApp(fakeHospitable(), { ADAPTER_TEST_MODE: "on", ADAPTER_TEST_MODE_FORCE: "on" });
  assert.equal((await testMode.handle(new Request("http://localhost/v1/connect", { method: "POST", headers: { "bizplug-signature": "test" }, body }))).status, 200);
  const env = { ADAPTER_BASE_URL: "https://x.example", ...secrets() };
  assert.throws(() => loadConfig({ ...env, ADAPTER_TEST_MODE: "on", NODE_ENV: "production" }), /refused/);
  assert.throws(() => loadConfig({ ...env, ADAPTER_TEST_MODE: "on" }), /refused/);
  assert.throws(() => loadConfig({ ...env, ADAPTER_BASE_URL: "http://localhost:8787", ADAPTER_TEST_MODE: "on", NODE_ENV: "production" }), /refused/);
  assert.equal(loadConfig({ ...env, ADAPTER_BASE_URL: "http://localhost:8787", ADAPTER_TEST_MODE: "on" }).testMode, true, "a developer's machine");
  assert.throws(() => loadConfig({ ...env, HOSPITABLE_CLIENT_ID: "only-one" }), /both/);
  assert.throws(() => loadConfig({ ...env, HOSPITABLE_BOOKING_HOSTS: "https://booking.hospitable.com" }), /not a host name/);
  // A read call needs the signature too, unless REQUIRE_SIGNED_READS is off (guards.test.ts).
  for (const strict of [makeApp(), makeApp(fakeHospitable(), { REQUIRE_SIGNED_READS: "on" })]) {
    const t = await strict.connect();
    assert.equal((await strict.call("GET", "/v1/units", undefined, { ...auth(t), "bizplug-signature": "" })).status, 401);
    assert.equal((await strict.call("GET", "/v1/units", undefined, { ...auth(t), "bizplug-signature": bizplugSignature("GET", "/v1/units") })).status, 200);
  }
});

test("book: partner_link answers the quote's link; nothing else is offered; stale, altered and foreign quotes are refused", async () => {
  const a = makeApp();
  const t = await a.connect();
  const quote = async () => (await a.call("POST", "/v1/quote", STAY, auth(t))).json.offer.signature.jws as string;
  const guest = { name: "Ana Maria Silva", email: "ana@example.com" };
  const before = a.hospitable.calls.length;
  const offer = await quote();
  const link = await a.call("POST", "/v1/book", { method: "partner_link", offer, ...STAY, guest }, auth(t));
  assert.equal(link.json.state, "redirect");
  assert.match(link.json.url, GO);
  assert.equal(link.json.url, payloadOf(offer).booking.direct_booking_url, "the link the signed offer carries");
  for (const method of ["bizplug_checkout", "host_confirms", "other"]) assert.equal((await a.call("POST", "/v1/book", { method, offer: await quote(), ...STAY, guest }, auth(t))).status, 400);
  assert.equal((await a.call("POST", "/v1/book", { method: "partner_link", offer: await quote(), ...STAY, adults: 1 }, auth(t))).status, 400, "another stay than the one quoted");
  assert.equal((await a.call("POST", "/v1/book", { method: "partner_link", offer: "a.b.c", ...STAY }, auth(t))).status, 400);
  const altered = (await quote()).split(".");
  altered[1] = Buffer.from(JSON.stringify({ ...payloadOf(altered.join(".")), price: { currency: "USD", agent_total: 1, minor_unit: true, exact: true, adjustments: [] } })).toString("base64url");
  assert.equal((await a.call("POST", "/v1/book", { method: "partner_link", offer: altered.join("."), ...STAY }, auth(t))).status, 400, "an offer changed after it was signed");
  assert.equal((await a.call("POST", "/v1/book", { method: "partner_link", offer: await quote(), ...STAY }, { ...auth(t), "bizplug-signature": "" })).status, 401, "booking calls are always signed");
  assert.ok(!JSON.stringify(a.hospitable.calls.slice(before)).includes("ana@example.com"), "a guest's details never reach Hospitable from here");
  assert.ok(!a.watched.text().includes("ana@example.com") && !a.watched.text().includes("Ana Maria"), "and are kept nowhere");
  const stale = await quote();
  a.advance(11 * 60_000);
  assert.equal((await a.call("POST", "/v1/book", { method: "partner_link", offer: stale, ...STAY }, auth(t))).status, 400);
  const b = makeApp();
  const tb = await b.connect();
  assert.equal((await b.call("POST", "/v1/book", { method: "partner_link", offer: await quote(), ...STAY }, auth(tb))).status, 400, "another adapter's offer");
  const other = await a.connect();
  assert.equal((await a.call("POST", "/v1/book", { method: "partner_link", offer: await quote(), ...STAY }, auth(other))).status, 400, "another connection's offer");
  for (const [m, p] of [["GET", "/v1/book/abc"], ["DELETE", "/v1/book/abc"], ["POST", "/v1/book/abc/confirm"]]) assert.equal((await a.call(m, p, m === "POST" ? {} : undefined, auth(t))).status, 404, "no holds in this adapter");
});

test("/go: only to Hospitable's booking link of a quote this adapter made, for a day, and not after the business disconnects", async () => {
  const hospitable = fakeHospitable();
  const deployment = secrets();
  const a = makeApp(hospitable, deployment);
  const t = await a.connect();
  const q = (await a.call("POST", "/v1/quote", STAY, auth(t))).json.offer.offer;
  const go = new URL(q.booking.direct_booking_url).pathname;
  assert.equal((await a.browse(go)).status, 302);
  assert.equal((await a.browse("/go/00000000-0000-4000-8000-000000000000")).status, 404);
  assert.equal((await a.browse(`/go/${"A".repeat(120)}`)).status, 404);
  assert.equal((await a.browse(`${go}?next=https://evil.example`)).location, fixture("quote.json").data.booking_url, "nothing in the address decides where");
  // Nobody else can make a link: one character changed is not a link, and neither is the offer's id.
  const id = go.slice(go.lastIndexOf("/") + 1);
  for (const at of [0, 8, Math.floor(id.length / 2), id.length - 1]) {
    const changed = id.slice(0, at) + (id[at] === "A" ? "B" : "A") + id.slice(at + 1);
    assert.equal((await a.browse(`/go/${changed}`)).status, 404, String(at));
  }
  assert.equal((await a.browse(`/go/${q.offer_id}`)).status, 404);
  // Another deployment's link is not this one's.
  const stranger = makeApp(hospitable);
  assert.equal((await stranger.browse(go)).status, 404);
  // Even a link this adapter sealed is looked at again when the guest opens it: only on to a host it forwards to now.
  const conn = a.kit.tokens.open(t)!;
  const elsewhere = a.kit.links.mint(conn, "https://evil.example/phish", a.clock() + 3600_000);
  assert.equal((await a.browse(elsewhere)).status, 404, "a link to another host is refused");
  assert.equal((await a.browse(a.kit.links.mint(conn, "http://booking.hospitable.com/book/1", a.clock() + 3600_000))).status, 404, "http");
  assert.equal((await a.browse(a.kit.links.mint(conn, "https://booking.hospitable.com:8443/book/1", a.clock() + 3600_000))).status, 404, "a port");
  assert.equal((await a.browse(a.kit.links.mint(conn, "https://booking.hospitable.com/book/1", a.clock() + 3600_000))).status, 302);
  // A host taken out of HOSPITABLE_BOOKING_HOSTS is not forwarded to any more, also for links made before.
  const wide = makeApp(fakeHospitable({ quote: { data: { ...fixture("quote.json").data, booking_url: "https://stays.example/book/1" } } }), { ...deployment, HOSPITABLE_BOOKING_HOSTS: "booking.hospitable.com stays.example" });
  const theirs = (await wide.call("POST", "/v1/quote", STAY, auth(t))).json.offer.offer.booking.direct_booking_url as string;
  assert.equal((await wide.browse(theirs)).location, "https://stays.example/book/1");
  assert.equal((await a.browse(theirs)).status, 404);

  a.advance(23 * 3600_000);
  assert.equal((await a.browse(go)).status, 302, "still answers after the 10-minute offer");
  a.advance(2 * 3600_000);
  assert.equal((await a.browse(go)).status, 404, "for one day");
  const fresh = (await a.call("POST", "/v1/quote", { ...STAY, check_in: "2027-03-22", check_out: "2027-03-25" }, auth(t))).json.offer.offer;
  const go2 = new URL(fresh.booking.direct_booking_url).pathname;
  assert.equal((await a.browse(go2)).status, 302);
  assert.deepEqual((await a.call("DELETE", "/v1/connect", undefined, auth(t))).json, { ok: true });
  const gone = await a.browse(go2);
  assert.equal(gone.status, 404, "after disconnecting, the link is dead");
  assert.match(gone.text, /expired/);
  assert.equal((await a.call("GET", "/v1/units", undefined, auth(t))).status, 401, "and so is the token");
});

test("properties are cached 5 minutes per connection; status reads them again", async () => {
  const a = makeApp();
  const t = await a.connect();
  const count = () => a.hospitable.to("/v2/properties?").length;
  const start = count();
  await a.call("GET", "/v1/units", undefined, auth(t));
  await a.call("GET", "/v1/units", undefined, auth(t));
  assert.equal(count() - start, 1);
  await a.call("GET", "/v1/status", undefined, auth(t));
  assert.equal(count() - start, 2);
  a.advance(5 * 60_000 + 1);
  await a.call("GET", "/v1/units", undefined, auth(t));
  assert.equal(count() - start, 3);
});

test("the adapter under a path: base_url with a path serves the same calls there and nowhere else", async () => {
  const a = makeApp(fakeHospitable(), { ADAPTER_BASE_URL: "https://stay.example/hospitable" });
  const body = JSON.stringify({ fields: { access_token: PAT } });
  const sig = bizplugSignature("POST", "/v1/connect", body, { aud: "https://stay.example/hospitable", htu: "https://stay.example/hospitable/v1/connect" });
  const r = await a.handle(new Request("http://localhost/hospitable/v1/connect", { method: "POST", headers: { "bizplug-signature": sig }, body }));
  assert.equal(r.status, 200);
  const t = (await r.json()).connection_token;
  const units = (path: string) => a.handle(new Request(`http://localhost${path}`, { headers: { ...auth(t), "bizplug-signature": bizplugSignature("GET", "/v1/units", "", {}, undefined, { base: "https://stay.example/hospitable" }) } }));
  assert.equal((await units("/hospitable/v1/units")).status, 200);
  assert.equal((await units("/v1/units")).status, 404);
  assert.equal((await units("/hospitablex/v1/units")).status, 404);
  assert.equal((await a.handle(new Request("http://localhost/hospitable/.well-known/jwks.json"))).status, 200);
  assert.equal((await a.handle(new Request("http://localhost/other/.well-known/jwks.json"))).status, 404);
  // A quote's link is under the path too.
  const q = await a.call("POST", "/v1/quote", STAY, auth(t));
  assert.match(q.json.offer.offer.booking.direct_booking_url, /^https:\/\/stay\.example\/hospitable\/go\/[A-Za-z0-9_-]{40,}$/);
  assert.equal((await a.browse(q.json.offer.offer.booking.direct_booking_url)).status, 302);
});
