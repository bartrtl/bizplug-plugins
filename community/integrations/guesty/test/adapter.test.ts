/** Connecting, and what BizPlug reads: status, units, the calendar and a signed quote. */
import assert from "node:assert/strict";
import { createPublicKey, randomBytes, verify } from "node:crypto";
import { test } from "node:test";
import { dayNo } from "../src/mapping.ts";
import { auth, CLIENT, CLIENT_ID, CLIENT_SECRET, fakeGuesty, fixture, makeApp, secrets, shows, STAY, UNIT } from "./helpers.ts";

const PAGE = "https://book.azul.example/properties/{unit}?checkIn={check_in}&checkOut={check_out}&minOccupancy={guests}";
const unauthorized = () => new Response(JSON.stringify({ message: "Unauthorized" }), { status: 401 });

// ---------------------------------------------------------------- connecting

test("the key set is public and names the signing key", async () => {
  const a = makeApp();
  const r = await a.call("GET", "/.well-known/jwks.json");
  assert.equal(r.status, 200);
  assert.equal(r.json.keys[0].crv, "Ed25519");
  assert.equal(r.json.keys[0].d, undefined);
});

test("connect: checks the credentials with Guesty; the connection is the token, and only Guesty's access token is kept, sealed", async () => {
  const a = makeApp();
  const r = await a.call("POST", "/v1/connect", { fields: { ...CLIENT, booking_url: PAGE } });
  assert.equal(r.status, 200);
  assert.match(r.json.connection_token, /^gst_[\w-]{40,}$/);
  assert.ok(r.json.connection_token.length <= 2048);
  assert.equal(r.json.label, "Guesty: 1 listing");
  // Guesty was asked for one token, with the business's own client id and secret.
  const asked = a.guesty.to("/oauth2/token");
  assert.equal(asked.length, 1);
  assert.deepEqual(Object.fromEntries(new URLSearchParams(asked[0].body as string)), { grant_type: "client_credentials", scope: "open-api", client_id: CLIENT_ID, client_secret: CLIENT_SECRET });
  const s = await a.call("GET", "/v1/status", undefined, auth(r.json.connection_token));
  assert.deepEqual(s.json, { ok: true, label: "Guesty: 1 listing", units: 1, billing: { state: "free" } });
  // What is kept: one entry, Guesty's access token. Not the client secret, not the connection token.
  assert.deepEqual(a.watched.kinds(), ["token"]);
  const stored = a.watched.text();
  assert.ok(stored.length > 10);
  assert.ok(!stored.includes(CLIENT_SECRET), "the client secret is not stored");
  assert.ok(!stored.includes(r.json.connection_token), "the connection token is not stored");
  assert.ok(!stored.includes("tok-1"), "Guesty's token is sealed");
});

test("connect: credentials Guesty refuses are a 400 and keep nothing; an unsigned connect is a 401", async () => {
  const refused = makeApp(fakeGuesty({ tokenStatus: 401 }));
  assert.equal((await refused.call("POST", "/v1/connect", { fields: { client_id: "x", client_secret: "y" } })).status, 400);
  const wrong = makeApp();
  const w = await wrong.call("POST", "/v1/connect", { fields: { client_id: CLIENT_ID, client_secret: "not-the-secret" } });
  assert.equal(w.status, 400);
  assert.deepEqual(w.json, { error: { code: "invalid_request", message: "Guesty refused this client id and secret." } });
  for (const app of [refused, wrong]) assert.deepEqual(app.watched.keys(), [], "nothing is written when Guesty refuses the credentials");
  const unsigned = makeApp();
  const u = await unsigned.call("POST", "/v1/connect", { fields: CLIENT }, { "bizplug-signature": "" });
  assert.equal(u.status, 401);
  assert.equal(u.json.error.code, "unauthorized");
  assert.equal(unsigned.guesty.calls.length, 0, "Guesty was not asked for a token");
});

test("connect: listing ids Guesty does not have are a 400; the try keeps Guesty's token and nothing of the connection, so the next try costs none", async () => {
  const a = makeApp();
  const r = await a.call("POST", "/v1/connect", { fields: { ...CLIENT, listing_ids: "aaaaaaaaaaaaaaaaaaaaaaaa", booking_url: PAGE } });
  assert.equal(r.status, 400);
  assert.match(r.json.error.message, /no active listing aaaaaaaaaaaaaaaaaaaaaaaa on this account/);
  // A listing the account has but does not offer is no better.
  const closed = await a.call("POST", "/v1/connect", { fields: { ...CLIENT, listing_ids: `${UNIT}, 66afac773445df0013074d3c` } });
  assert.equal(closed.status, 400);
  assert.match(closed.json.error.message, /no active listing 66afac773445df0013074d3c on this account/);
  // Guesty took the client id and secret, so the access token it gave is kept, sealed, under a name that stands for
  // the two. Nothing else is: no client id, no secret, no listing id, no address.
  assert.deepEqual(a.watched.kinds(), ["token"]);
  for (const text of [CLIENT_ID, CLIENT_SECRET, "aaaaaaaaaaaaaaaaaaaaaaaa", "66afac773445df0013074d3c", UNIT, "book.azul.example", "tok-1"]) assert.ok(!shows(a.watched.text(), text), text);
  // With the list corrected the business is connected, and Guesty was asked for one token in all three tries.
  const ok = await a.call("POST", "/v1/connect", { fields: { ...CLIENT, listing_ids: UNIT } });
  assert.equal(ok.status, 200);
  assert.equal(a.guesty.to("/oauth2/token").length, 1);
  assert.equal(a.guesty.tokenCount(), 1);
  assert.deepEqual(a.watched.kinds(), ["token"]);
  assert.equal((await a.call("GET", "/v1/units", undefined, auth(ok.json.connection_token))).status, 200);
});

test("connect: Guesty's limit of new tokens answers 503 with when to come back; an account with nothing to offer cannot connect", async () => {
  const spent = await makeApp(fakeGuesty({ tokenStatus: 429 })).call("POST", "/v1/connect", { fields: CLIENT });
  assert.equal(spent.status, 503);
  assert.match(spent.json.error.message, /limit of new access tokens for this client id is reached/);
  assert.equal(spent.headers.get("retry-after"), "3600");
  const none = makeApp(fakeGuesty({ on: (c) => (c.path === "/v1/listings" ? Response.json({ results: [{ _id: UNIT, title: "Closed", active: false }] }) : undefined) }));
  const r = await none.call("POST", "/v1/connect", { fields: CLIENT });
  assert.equal(r.status, 400);
  assert.match(r.json.error.message, /no active listings/);
  // Guesty's token for the credentials is kept for a next try; of the connection, nothing.
  assert.deepEqual(none.watched.kinds(), ["token"]);
  // The limit left nothing behind.
  const limited = makeApp(fakeGuesty({ tokenStatus: 429 }));
  await limited.call("POST", "/v1/connect", { fields: CLIENT });
  assert.deepEqual(limited.watched.keys(), []);
});

test("connect needs well-formed fields, and asks Guesty for no token until they are", async () => {
  const a = makeApp();
  const many = Array.from({ length: 51 }, () => randomBytes(12).toString("hex")).join(",");
  for (const fields of [{}, { client_id: CLIENT_ID }, { client_secret: CLIENT_SECRET }, { client_id: " ", client_secret: CLIENT_SECRET }, { client_id: "x".repeat(201), client_secret: "y" }, { client_id: "x", client_secret: "y".repeat(501) }, { ...CLIENT, listing_ids: "abc" }, { ...CLIENT, listing_ids: many }]) {
    const r = await a.call("POST", "/v1/connect", { fields });
    assert.equal(r.status, 400, JSON.stringify(fields).slice(0, 80));
  }
  assert.equal((await a.call("POST", "/v1/connect", { nothing: 1 })).status, 400);
  assert.equal((await a.call("POST", "/v1/connect", { fields: [] })).status, 400);
  for (const booking_url of ["http://book.azul.example/stay", "https://{unit}.book.example/x", "https://user:pw@book.azul.example/", "https://book.azul.example:8443/stay", "javascript:alert(1)", "book.azul.example/stay"]) {
    const r = await a.call("POST", "/v1/connect", { fields: { ...CLIENT, booking_url } });
    assert.equal(r.status, 400, booking_url);
  }
  assert.equal(a.guesty.tokenCount(), 0);
  assert.equal(a.guesty.calls.length, 0, "Guesty was not called at all");
  assert.equal((await a.call("POST", "/v1/connect", { fields: { ...CLIENT, booking_url: "https://book.azul.example/stay?in={check_in}" } })).status, 200);
  // The same listing named twice is one listing.
  const twice = await a.call("POST", "/v1/connect", { fields: { ...CLIENT, listing_ids: `${UNIT} ${UNIT}` } });
  assert.equal(twice.status, 200);
  await a.call("GET", "/v1/units", undefined, auth(twice.json.connection_token));
  a.advance(6 * 60_000);
  await a.call("GET", "/v1/units", undefined, auth(twice.json.connection_token));
  assert.equal(new URL(a.guesty.to("/v1/listings").at(-1)!.url).searchParams.get("ids"), UNIT);
});

test("a connection is kept nowhere: the token carries it sealed, and any instance of the deployment opens it", async () => {
  const guesty = fakeGuesty();
  const deployment = secrets();
  const a = makeApp(guesty, deployment);
  const token = await a.connect({ listing_ids: UNIT, booking_url: "https://book.azul.example/stay" });
  // No record of the connection was written: no client id, no secret, no token, no address. The one entry is
  // Guesty's access token, which is sealed (token.test.ts).
  assert.deepEqual(a.watched.kinds(), ["token"]);
  const stored = a.watched.text();
  for (const text of [CLIENT_ID, CLIENT_SECRET, token, "tok-1", "book.azul.example", UNIT]) assert.ok(!stored.includes(text), text);
  // Nothing in the token can be read without the adapter's secret key.
  const inside = Buffer.from(token.slice(4), "base64url").toString("latin1");
  for (const text of [CLIENT_ID, CLIENT_SECRET, "book.azul.example", UNIT]) assert.ok(!token.includes(text) && !inside.includes(text), text);
  // Another instance of the same deployment, with its own memory, serves the token at once, with what the business chose.
  const b = makeApp(guesty, deployment, undefined, { store: a.store, now: a.clock });
  assert.deepEqual((await b.call("GET", "/v1/units", undefined, auth(token))).json.units.map((u: { id: string }) => u.id), [UNIT]);
  assert.equal(new URL(guesty.to("/v1/listings").at(-1)!.url).searchParams.get("ids"), UNIT);
  // So does one that shares nothing with it but the two secrets: the connection needs no store.
  const c = makeApp(guesty, deployment);
  assert.equal((await c.call("GET", "/v1/units", undefined, auth(token))).status, 200);
  // Another deployment (another secret key) does not, even on the same store; neither does a token with one
  // character changed, or one that says it is another adapter's.
  const stranger = makeApp(guesty, {}, undefined, { store: a.store, now: a.clock });
  assert.equal((await stranger.call("GET", "/v1/units", undefined, auth(token))).status, 401);
  const last = token.at(-1) === "A" ? "B" : "A";
  assert.equal((await a.call("GET", "/v1/units", undefined, auth(token.slice(0, -1) + last))).status, 401);
  assert.equal((await a.call("GET", "/v1/units", undefined, auth(`ldg_${token.slice(4)}`))).status, 401);
});

test("connection details that would not fit in a token are refused with what to do, before Guesty is asked for a token", async () => {
  // A token is at most 2,048 characters (stay/1). A very long page address does not fit in one.
  const noise = (n: number) => randomBytes(n).toString("base64url").slice(0, n);
  const a = makeApp();
  const r = await a.call("POST", "/v1/connect", { fields: { ...CLIENT, booking_url: `https://book.azul.example/stay?x=${noise(1900)}` } });
  assert.equal(r.status, 400);
  assert.match(r.json.error.message, /do not fit in a connection token/);
  assert.equal(a.guesty.tokenCount(), 0, "none of the day's five access tokens was spent on it");
  // 50 chosen listings and a page address fit beside a client id of 64 characters and a secret of 128, with room
  // to spare. Random text, so nothing here is helped by repetition.
  const ids = Array.from({ length: 50 }, () => randomBytes(12).toString("hex"));
  const listings = { results: ids.map((_id, i) => ({ _id, title: `Home ${i}`, accommodates: 2, active: true, isListed: true })) };
  const connectWith = async (idLength: number, secretLength: number, chosen: string[]) => {
    const id = noise(idLength);
    const secret = noise(secretLength);
    const app = makeApp(fakeGuesty({ clients: { [id]: secret }, on: (c) => (c.path === "/v1/listings" ? Response.json(listings) : undefined) }));
    return { app, r: await app.call("POST", "/v1/connect", { fields: { client_id: id, client_secret: secret, listing_ids: chosen.join(","), booking_url: PAGE } }) };
  };
  const usual = await connectWith(64, 128, ids);
  assert.equal(usual.r.status, 200);
  assert.ok(usual.r.json.connection_token.length <= 1700, String(usual.r.json.connection_token.length));
  assert.equal(usual.r.json.label, "Guesty: 50 listings");
  // The longest id and secret this adapter takes (200 and 500) fit with 30 chosen listings, and with none chosen.
  for (const chosen of [ids.slice(0, 30), []]) {
    const long = await connectWith(200, 500, chosen);
    assert.equal(long.r.status, 200, String(chosen.length));
    assert.ok(long.r.json.connection_token.length <= 2048, String(long.r.json.connection_token.length));
  }
  // With all 50 they do not: refused with what to do, and again before a token is spent.
  const most = await connectWith(200, 500, ids);
  assert.equal(most.r.status, 400);
  assert.match(most.r.json.error.message, /do not fit in a connection token: give fewer ids/);
  assert.equal(most.app.guesty.tokenCount(), 0);
});

test("an answer names a few of many: 50 listing ids Guesty does not have make a message that fits", async () => {
  const ids = Array.from({ length: 50 }, (_, i) => `aaaaaaaaaaaaaaaaaaaaaa${String(i).padStart(2, "0")}`);
  const r = await makeApp().call("POST", "/v1/connect", { fields: { ...CLIENT, listing_ids: ids.join(",") } });
  assert.equal(r.status, 400);
  assert.ok(r.json.error.message.length <= 300, String(r.json.error.message.length));
  assert.match(r.json.error.message, /no active listing aaaaaaaaaaaaaaaaaaaaaa00, .* and 45 more on this account/);
});

test("disconnect revokes the token on every instance that shares the store, and keeps of the connection only that it ended", async () => {
  const guesty = fakeGuesty();
  const deployment = secrets();
  const a = makeApp(guesty, deployment);
  const b = makeApp(guesty, deployment, undefined, { store: a.store, now: a.clock });
  const t = await a.connect();
  assert.equal((await b.call("GET", "/v1/status", undefined, auth(t))).status, 200);
  assert.deepEqual((await a.call("DELETE", "/v1/connect", undefined, auth(t))).json, { ok: true });
  assert.equal((await a.call("GET", "/v1/status", undefined, auth(t))).status, 401);
  // The other instance saw the connection work a moment ago: it asks the store again within a minute.
  a.advance(61_000);
  assert.equal((await b.call("GET", "/v1/status", undefined, auth(t))).status, 401);
  // All that is kept of the connection is that it ended: its id, never its credentials. Guesty's access token is
  // the client id's, not the connection's: it stays sealed where it is until it ends, a day after Guesty gave it.
  assert.deepEqual(a.watched.kinds(), ["revoked", "token"]);
  for (const text of [CLIENT_ID, CLIENT_SECRET, t, "tok-1"]) assert.ok(!shows(a.watched.text(), text), text);
  assert.equal(guesty.tokenCount(), 1);
  a.advance(24 * 3600_000);
  assert.deepEqual((await a.watched.live()).map((k) => k.replace(/:.*/, "")), ["revoked"]);
  // The ended token stays ended, also for a business that connects again with the same credentials.
  const again = await a.connect();
  assert.equal((await a.call("GET", "/v1/status", undefined, auth(again))).status, 200);
  assert.equal((await a.call("GET", "/v1/status", undefined, auth(t))).status, 401);
  assert.equal((await b.call("GET", "/v1/status", undefined, auth(t))).status, 401);
});

test("a wrong or missing token answers 401", async () => {
  const a = makeApp();
  await a.connect();
  assert.equal((await a.call("GET", "/v1/units")).status, 401);
  assert.equal((await a.call("GET", "/v1/units", undefined, auth("gst_not-a-real-token-at-all"))).status, 401);
  assert.equal((await a.call("GET", "/v1/units", undefined, auth(`gst_${"x".repeat(40)}`))).status, 401);
});

// ---------------------------------------------------------------- status and units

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

test("units: unlisted listings are left out", async () => {
  const a = makeApp();
  const t = await a.connect();
  const r = await a.call("GET", "/v1/units", undefined, auth(t));
  assert.deepEqual(r.json.units.map((u: { id: string }) => u.id), [UNIT]);
});

test("units: the same order on every instance, and at most 50 are offered", async () => {
  const names = ["Zeta", "alpha", "Beta", "alpha", "Ålesund"];
  const few = { results: names.map((title, i) => ({ _id: `66afac773445df00130740${String(names.length - i).padStart(2, "0")}`, title, accommodates: 2, active: true, isListed: true })) };
  const a = makeApp(fakeGuesty({ on: (c) => (c.path === "/v1/listings" ? Response.json(few) : undefined) }));
  const t = await a.connect();
  const listed = (await a.call("GET", "/v1/units", undefined, auth(t))).json.units as { id: string; name: string }[];
  // By name in one fixed locale, and by id where names are the same.
  assert.deepEqual(listed.map((u) => u.name), ["Ålesund", "alpha", "alpha", "Beta", "Zeta"]);
  assert.deepEqual(listed.filter((u) => u.name === "alpha").map((u) => u.id), ["66afac773445df0013074002", "66afac773445df0013074004"]);

  const sixty = { results: Array.from({ length: 60 }, (_, i) => ({ _id: `66afac773445df00130741${String(i).padStart(2, "0")}`, title: `Home ${String(i).padStart(2, "0")}`, accommodates: 2, active: true, isListed: true })) };
  const b = makeApp(fakeGuesty({ on: (c) => (c.path === "/v1/listings" ? Response.json(sixty) : undefined) }));
  const r = await b.call("POST", "/v1/connect", { fields: CLIENT });
  assert.equal(r.json.label, "Guesty: 60 listings (first 50 offered)");
  const s = await b.call("GET", "/v1/status", undefined, auth(r.json.connection_token));
  assert.deepEqual(s.json, { ok: true, label: "Guesty: 60 listings (first 50 offered)", units: 50, billing: { state: "free" } });
  const offered = (await b.call("GET", "/v1/units", undefined, auth(r.json.connection_token))).json.units as { name: string }[];
  assert.equal(offered.length, 50);
  assert.equal(offered.at(-1)!.name, "Home 49");
});

test("listings are read once for calls that arrive together, kept 5 minutes, and read again for the status after one", async () => {
  let two = false;
  const second = { ...fixture("listings.json").results[0], _id: "66afac773445df0013074d3e", title: "Villa Branca" };
  const g = fakeGuesty({ on: (c) => (two && c.path === "/v1/listings" ? Response.json({ results: [fixture("listings.json").results[0], second] }) : undefined) });
  const a = makeApp(g);
  const t = await a.connect();
  const listed = () => g.to("/v1/listings").length;
  assert.equal(listed(), 1);
  // BizPlug asks for the status right after connecting: answered from what connecting just read.
  await a.call("GET", "/v1/status", undefined, auth(t));
  await a.call("GET", "/v1/units", undefined, auth(t));
  assert.equal(listed(), 1);
  // A minute on, the status reads the account again, and its label follows the account.
  two = true;
  a.advance(61_000);
  assert.deepEqual((await a.call("GET", "/v1/status", undefined, auth(t))).json, { ok: true, label: "Guesty: 2 listings", units: 2, billing: { state: "free" } });
  assert.equal(listed(), 2);
  await a.call("GET", "/v1/units", undefined, auth(t));
  assert.equal(listed(), 2);
  // Five minutes on, ten calls at the same moment read it once.
  a.advance(5 * 60_000);
  const all = await Promise.all(Array.from({ length: 10 }, () => a.call("GET", "/v1/units", undefined, auth(t))));
  assert.ok(all.every((r) => r.status === 200 && r.json.units.length === 2));
  assert.equal(listed(), 3);
});

// ---------------------------------------------------------------- calendar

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

test("a date that does not exist is refused, on the calendar and on a quote", async () => {
  assert.ok(Number.isNaN(dayNo("2027-02-30")));
  assert.ok(Number.isNaN(dayNo("2027-13-01")));
  assert.ok(Number.isNaN(dayNo("2027-3-1")));
  assert.equal(dayNo("2028-02-29") - dayNo("2028-02-28"), 1);
  const a = makeApp();
  const t = await a.connect();
  a.guesty.calls.length = 0;
  assert.equal((await a.call("GET", `/v1/calendar?unit=${UNIT}&from=2027-02-27&to=2027-02-30`, undefined, auth(t))).status, 400);
  assert.equal((await a.call("POST", "/v1/quote", { ...STAY, check_in: "2027-02-30", check_out: "2027-03-03" }, auth(t))).status, 400);
  assert.equal((await a.call("POST", "/v1/quote", { ...STAY, check_in: "2027-04-29", check_out: "2027-04-31" }, auth(t))).status, 400);
  assert.equal(a.guesty.calls.length, 0, "Guesty is not asked about a day that does not exist");
});

// ---------------------------------------------------------------- quote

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
  assert.match(payload.booking.direct_booking_url, /^https:\/\/guesty\.adapter\.example\/go\/[A-Za-z0-9_-]{40,}$/);
  assert.equal(payload.agent_permission.may_quote_as_official_direct_offer, true);
  // Guesty was asked to keep its terms.
  const q = a.guesty.calls.find((c) => c.url.endsWith("/v1/quotes"))!.body as Record<string, unknown>;
  assert.equal(q.ignoreTerms, false);
  assert.equal(q.ignoreCalendar, false);
  // The partner link goes to the business's own page with the stay.
  const go = await a.browse(payload.booking.direct_booking_url);
  assert.equal(go.status, 302);
  assert.equal(go.location, `https://book.azul.example/stay?unit=${UNIT}&check_in=2027-03-12&check_out=2027-03-15&adults=2&children=1&guests=3`);
});

test("a quote is kept nowhere: Guesty's quote travels sealed in the offer's id, and the store holds nothing of the stay or the price", async () => {
  const a = makeApp();
  const t = await a.connect({ booking_url: "https://book.azul.example/stay" });
  const r = await a.call("POST", "/v1/quote", STAY, auth(t));
  const answer = JSON.stringify(r.json);
  // Guesty's own quote and rate plan are needed again to book. They are in the offer id, where only this adapter reads them.
  for (const text of [fixture("quote.json")._id, "66df0a57a26418df2310812f", "book.azul.example", CLIENT_ID]) assert.ok(!answer.includes(text), text);
  assert.ok(r.json.offer.offer.offer_id.length >= 40);
  // Nothing was written for the quote: the store holds what it held after connecting.
  assert.deepEqual(a.watched.kinds(), ["token"]);
  for (const text of ["43912", "2027-03-12", UNIT, "book.azul.example", fixture("quote.json")._id]) assert.ok(!a.watched.text().includes(text), text);
  // Two quotes for the same stay are two offers.
  const again = await a.call("POST", "/v1/quote", STAY, auth(t));
  assert.notEqual(again.json.offer.offer.offer_id, r.json.offer.offer.offer_id);
});

test("quote: the day of arrival is always read, also when it is yesterday in UTC", async () => {
  const a = makeApp();
  const t = await a.connect();
  const read = () => {
    const q = new URL(a.guesty.to("/calendar/").at(-1)!.url).searchParams;
    return `${q.get("startDate")}..${q.get("endDate")}`;
  };
  // NOW is 2027-03-01T12:00Z: a guest in Honolulu arriving "today", 28 February there.
  const r = await a.call("POST", "/v1/quote", { ...STAY, check_in: "2027-02-28", check_out: "2027-03-03" }, auth(t));
  assert.equal(r.json.state, "quoteable");
  assert.equal(r.json.offer.offer.request.check_in, "2027-02-28");
  assert.equal(read(), "2027-02-28..2027-03-10");
  // When that day is taken, the quote says so because it was read, and suggests nothing that starts before today.
  const g = fakeGuesty({ days: (date) => ({ date, price: 120, currency: "USD", status: date === "2027-02-28" ? "booked" : "available", minNights: 2 }) });
  const b = makeApp(g);
  const taken = await b.call("POST", "/v1/quote", { ...STAY, check_in: "2027-02-28", check_out: "2027-03-03" }, auth(await b.connect()));
  assert.equal(taken.json.state, "unavailable");
  assert.equal(taken.json.offer.offer.availability.reason, "dates_unavailable");
  for (const alt of taken.json.alternatives) assert.ok(alt.check_in >= "2027-03-01", alt.check_in);
  // An arrival today or later is read from a week before it, never from before today.
  await a.call("POST", "/v1/quote", { ...STAY, check_in: "2027-03-03", check_out: "2027-03-06" }, auth(t));
  assert.equal(read(), "2027-03-01..2027-03-13");
  await a.call("POST", "/v1/quote", STAY, auth(t));
  assert.equal(read(), "2027-03-05..2027-03-22");
  // The day before yesterday has passed everywhere.
  const past = await a.call("POST", "/v1/quote", { ...STAY, check_in: "2027-02-27", check_out: "2027-03-02" }, auth(t));
  assert.equal(past.status, 400);
  assert.match(past.json.error.message, /check_in has passed/);
});

test("quote: a long stay is read in one call, without the week either side", async () => {
  const a = makeApp();
  const t = await a.connect();
  const r = await a.call("POST", "/v1/quote", { ...STAY, check_in: "2027-04-01", check_out: "2027-07-01" }, auth(t));
  assert.equal(r.json.state, "quoteable");
  const q = new URL(a.guesty.to("/calendar/").at(-1)!.url).searchParams;
  assert.deepEqual([q.get("startDate"), q.get("endDate")], ["2027-04-01", "2027-07-01"]);
  assert.equal(r.json.offer.offer.price.breakdown.length, 91);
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

test("quote: a rate plan in another currency than the calendar is unknown, never a total in the wrong money", async () => {
  const a = makeApp(fakeGuesty({ days: (date) => ({ date, price: 100, currency: "EUR", status: "available" }) }));
  const t = await a.connect();
  const r = await a.call("POST", "/v1/quote", STAY, auth(t));
  assert.equal(r.json.state, "unknown");
  assert.equal(r.json.offer, undefined);
});

test("a currency whose minor unit is not the same in every runtime is never priced: no price on the calendar, no signed total", async () => {
  // HUF has 2 digits in some Node releases and 0 in others (stay/1 §1.1): BizPlug could read one signed total a
  // hundred times apart from what was meant.
  const inHuf = JSON.parse(JSON.stringify(fixture("quote.json")).replaceAll('"USD"', '"HUF"'));
  const g = fakeGuesty({
    days: (date) => ({ date, price: 42000, currency: "HUF", status: "available" }),
    on: (c) => (c.path === "/v1/quotes" ? new Response(JSON.stringify(inHuf), { status: 201, headers: { "content-type": "application/json" } }) : undefined),
  });
  const a = makeApp(g);
  const t = await a.connect();

  const cal = await a.call("GET", `/v1/calendar?unit=${UNIT}&from=2027-03-12&to=2027-03-14`, undefined, auth(t));
  assert.equal(cal.status, 200);
  assert.equal(cal.json.currency, "HUF");
  assert.deepEqual(cal.json.days, [{ date: "2027-03-12", available: true }, { date: "2027-03-13", available: true }, { date: "2027-03-14", available: true }]);

  const r = await a.call("POST", "/v1/quote", STAY, auth(t));
  assert.equal(r.status, 200);
  assert.deepEqual(r.json, { state: "unknown", reason: "A price in HUF cannot be passed on safely." });
  // Guesty was asked and did quote: it is the adapter that signs nothing.
  assert.equal(g.calls.filter((c) => c.path === "/v1/quotes").length, 1);
});

test("quote: a stay Guesty declines to quote is unknown, and a refusal about the stay is not taken for a token problem", async () => {
  // Guesty answers 401 for some refusals that are about the stay. That costs no new token and is not "reconnect".
  const g = fakeGuesty({ on: (c) => (c.path === "/v1/quotes" ? new Response(JSON.stringify({ message: "Listing calendar is blocked for these nights" }), { status: 401 }) : undefined) });
  const a = makeApp(g);
  const t = await a.connect();
  const r = await a.call("POST", "/v1/quote", STAY, auth(t));
  assert.equal(r.status, 200);
  assert.deepEqual(r.json, { state: "unknown", reason: "Guesty declined to quote this stay." });
  assert.equal(g.tokenCount(), 1);
  assert.equal(g.to("/v1/quotes").length, 1, "asked once");
});

// ---------------------------------------------------------------- errors

test("errors: unknown token 401, Guesty 429 is a 503 with Retry-After, 5xx a 503, bad input 400", async () => {
  const a = makeApp();
  assert.equal((await a.call("GET", "/v1/units", undefined, auth("gst_" + "x".repeat(40)))).status, 401);
  const g = fakeGuesty({ on: (c) => (c.path === "/v1/listings" && g.to("/v1/listings").length > 1 ? new Response("{}", { status: 429, headers: { "retry-after": "17" } }) : undefined) });
  const b = makeApp(g);
  const t = await b.connect();
  // A minute on, the status reads the account again.
  b.advance(61_000);
  const r = await b.call("GET", "/v1/status", undefined, auth(t));
  assert.equal(r.status, 503);
  assert.equal(r.json.error.code, "upstream_unavailable");
  assert.equal(r.headers.get("retry-after"), "17");
  const down = makeApp(fakeGuesty({ on: (c) => (c.path.includes("/calendar/") ? new Response("<html>Bad gateway</html>", { status: 502 }) : undefined) }));
  const d = await down.call("GET", `/v1/calendar?unit=${UNIT}&from=2027-03-01&to=2027-03-02`, undefined, auth(await down.connect()));
  assert.equal(d.status, 503);
  assert.equal(d.json.error.message, "Guesty answered 502.");
  const bad = await a.call("POST", "/v1/quote", { ...STAY, check_out: "2027-03-12" }, auth(await a.connect()));
  assert.equal(bad.status, 400);
  assert.deepEqual(Object.keys(bad.json), ["error"]);
  assert.deepEqual(Object.keys(bad.json.error).sort(), ["code", "message"]);
});

test("after connecting: access Guesty refuses asks the business to reconnect; a refusal of another kind is the adapter's to report", async () => {
  let answer: (() => Response) | null = null;
  const g = fakeGuesty({ on: (c) => (answer && c.path.includes("/calendar/") ? answer() : undefined) });
  const a = makeApp(g);
  const t = await a.connect();
  const cal = () => a.call("GET", `/v1/calendar?unit=${UNIT}&from=2027-03-01&to=2027-03-02`, undefined, auth(t));
  // A token minutes old that Guesty refuses is not cured by another one: 401, and none of the day's five is spent.
  answer = unauthorized;
  const r = await cal();
  assert.equal(r.status, 401);
  assert.equal(r.json.error.code, "unauthorized");
  assert.match(r.json.error.message, /reconnect the Guesty account/);
  assert.equal(g.tokenCount(), 1);
  // A 403 or a 404 that is about the request says so, without Guesty's own words.
  answer = () => new Response(JSON.stringify({ message: "Listing not found", guest: "Ana Silva" }), { status: 404 });
  const n = await cal();
  assert.equal(n.status, 503);
  assert.equal(n.json.error.message, "Guesty refused the request (404).");
});
