import assert from "node:assert/strict";
import { test } from "node:test";
import { AdapterError, createKit, createStayApp, json, loadKitConfig, MemoryKv, payloadOf, type Kv, type StayAdapter } from "../src/index.ts";
import { BASE, clock, env, instance, secrets, STAY } from "./helpers.ts";

test("the whole of stay/1, with nothing stored but what must happen once", async () => {
  const a = instance();
  const token = await a.connect({ booking_url: "https://casa-azul.example/book" });
  assert.equal(a.memory.size, 1, "after connecting, only the used signature is remembered");

  const status = await a.bizplug.call("GET", "/v1/status", { token });
  assert.deepEqual(status.json, { ok: true, label: "Harbour: Casa Azul (2 rooms)", units: 2, billing: { state: "free" } });
  const units = await a.bizplug.call("GET", "/v1/units", { token });
  assert.deepEqual(units.json.units.map((u: { id: string }) => u.id), ["villa", "studio"]);
  const cal = await a.bizplug.call("GET", "/v1/calendar?unit=villa&from=2027-04-10&to=2027-04-16", { token });
  assert.equal(cal.json.days.length, 7);
  assert.deepEqual(cal.json.days[0], { date: "2027-04-10", available: true, price: 28800, min_nights: 2 });

  const quote = await a.bizplug.call("POST", "/v1/quote", { token, body: STAY });
  assert.equal(quote.json.state, "quoteable");
  const offer = quote.json.offer.offer;
  assert.deepEqual(payloadOf(quote.json.offer.signature.jws), offer);
  assert.equal(offer.canonical_domain, "adapter.example");
  assert.equal(offer.node_id, "harbour-example");
  assert.deepEqual(offer.price, { currency: "EUR", agent_total: 78000, minor_unit: true, exact: true, adjustments: [{ label: "Cleaning", amount: 6000 }] });
  assert.deepEqual(offer.booking.checkout, ["partner_link", "bizplug_checkout", "host_confirms"]);
  assert.ok(offer.booking.direct_booking_url.startsWith(`${BASE}/go/`));

  // The link forwards to the business's own page, and only there.
  const go = await a.bizplug.browse(offer.booking.direct_booking_url.slice(BASE.length));
  assert.equal(go.status, 302);
  assert.equal(go.headers.get("location"), "https://casa-azul.example/book?room=villa&from=2027-04-12&to=2027-04-15");
  assert.equal(go.headers.get("referrer-policy"), "no-referrer");

  const book = (method: string, q = quote) => a.bizplug.call("POST", "/v1/book", { token, body: { method, offer: q.json.offer.signature.jws, ...STAY, guest: { name: "Ana Silva", email: "ana@example.com" } } });
  assert.deepEqual((await book("partner_link")).json, { state: "redirect", url: offer.booking.direct_booking_url });

  const held = await book("bizplug_checkout");
  assert.equal(held.json.state, "held");
  assert.ok(Date.parse(held.json.hold_until) >= a.time.now() + 35 * 60_000);
  assert.deepEqual((await book("bizplug_checkout")).json, held.json, "the same quote booked twice is one hold");
  assert.equal(a.harbour.reservations.size, 1);

  const pay = (amount: number) => a.bizplug.call("POST", `/v1/book/${held.json.id}/confirm`, { token, body: { payment: { provider: "stripe", reference: "pi_1", amount, currency: "EUR" } } });
  assert.equal((await pay(1)).status, 400, "a payment of another amount confirms nothing");
  const confirmed = await pay(78000);
  assert.equal(confirmed.json.state, "confirmed");
  assert.deepEqual((await pay(78000)).json, confirmed.json, "confirming twice confirms once");
  assert.deepEqual((await a.bizplug.call("GET", `/v1/book/${held.json.id}`, { token })).json, { state: "confirmed", id: held.json.id, reservation_id: confirmed.json.reservation_id });
  assert.equal((await a.bizplug.call("DELETE", `/v1/book/${held.json.id}`, { token })).status, 400);

  // The nights are taken now: the same stay quotes as not available, signed.
  const taken = await a.bizplug.call("POST", "/v1/quote", { token, body: STAY });
  assert.equal(taken.json.state, "unavailable");
  assert.equal(taken.json.offer.offer.availability.reason, "dates_unavailable");
});

test("no database: another instance with the same keys serves a token, a quote and a link it never saw", async () => {
  const deployment = secrets();
  const time = clock();
  const one = instance(deployment, { time });
  const two = instance(deployment, { time, harbour: one.harbour });
  assert.notEqual(one.store, two.store, "each instance has only its own memory");
  const token = await one.connect({ booking_url: "https://casa-azul.example/book" });
  assert.equal((await two.bizplug.call("GET", "/v1/status", { token })).status, 200);
  const quote = await one.bizplug.call("POST", "/v1/quote", { token, body: STAY });
  const jws = quote.json.offer.signature.jws;
  const booked = await two.bizplug.call("POST", "/v1/book", { token, body: { method: "host_confirms", offer: jws, ...STAY, guest: { name: "Ana", email: "ana@example.com" } } });
  assert.equal(booked.json.state, "requested");
  assert.deepEqual((await one.bizplug.call("GET", `/v1/book/${booked.json.id}`, { token })).json, { state: "requested", id: booked.json.id });
  const go = await two.bizplug.browse(quote.json.offer.offer.booking.direct_booking_url.slice(BASE.length));
  assert.equal(go.status, 302);
});

test("only the connection a quote and a booking were made for can use them", async () => {
  const a = instance();
  const mine = await a.connect();
  const yours = await a.connect();
  assert.notEqual(mine, yours);
  const quote = await a.bizplug.call("POST", "/v1/quote", { token: mine, body: STAY });
  const body = { method: "host_confirms", offer: quote.json.offer.signature.jws, ...STAY, guest: { name: "Ana", email: "ana@example.com" } };
  const stolen = await a.bizplug.call("POST", "/v1/book", { token: yours, body });
  assert.equal(stolen.status, 400);
  assert.match(stolen.json.error.message, /not a quote for this connection/);
  const booked = await a.bizplug.call("POST", "/v1/book", { token: mine, body });
  assert.equal((await a.bizplug.call("GET", `/v1/book/${booked.json.id}`, { token: yours })).status, 404);
  assert.equal((await a.bizplug.call("POST", "/v1/book", { token: mine, body: { ...body, check_out: "2027-04-16" } })).status, 400, "another stay than the one quoted");
  // One quote, one reservation: not a second one by another method, and the first call's answer for as long as it is asked.
  const other = await a.bizplug.call("POST", "/v1/book", { token: mine, body: { ...body, method: "bizplug_checkout" } });
  assert.equal(other.status, 400);
  assert.match(other.json.error.message, /already booked another way/);
  const later = { ...STAY, check_in: "2027-05-10", check_out: "2027-05-13" };
  const fresh = await a.bizplug.call("POST", "/v1/quote", { token: mine, body: later });
  assert.equal(fresh.json.state, "quoteable");
  a.time.advance(11 * 60_000);
  assert.deepEqual((await a.bizplug.call("POST", "/v1/book", { token: mine, body })).json, booked.json, "a repeat after the quote ended still answers the booking");
  const late = await a.bizplug.call("POST", "/v1/book", { token: mine, body: { ...body, ...later, offer: fresh.json.offer.signature.jws } });
  assert.equal(late.status, 400);
  assert.match(late.json.error.message, /expired/);
  assert.equal(a.harbour.reservations.size, 1);
});

test("BizPlug's signature is required on every call, and a token alone opens nothing", async () => {
  const a = instance();
  const token = await a.connect();
  for (const [method, path] of [["GET", "/v1/status"], ["GET", "/v1/units"], ["GET", "/v1/calendar?unit=villa&from=2027-04-10&to=2027-04-16"], ["POST", "/v1/quote"], ["POST", "/v1/book"], ["DELETE", "/v1/connect"], ["POST", "/v1/connect"]] as const) {
    const r = await a.bizplug.call(method, path, { token, signature: false, ...(method === "POST" ? { body: STAY } : {}) });
    assert.equal(r.status, 401, `${method} ${path}`);
    assert.match(r.json.error.message, /signature was refused: missing/);
    assert.equal((await a.bizplug.call(method, path, { token, signature: "test", ...(method === "POST" ? { body: STAY } : {}) })).status, 401);
  }
  // A signature made for one call does not open another.
  const forStatus = a.bizplug.signature("GET", "/v1/status");
  assert.equal((await a.bizplug.call("GET", "/v1/units", { token, signature: forStatus })).status, 401);
  assert.equal((await a.bizplug.call("GET", "/v1/status", { token, signature: forStatus })).status, 200);
  assert.equal((await a.bizplug.call("GET", "/v1/status", { token, signature: forStatus })).status, 401, "and not twice");
});

test("REQUIRE_SIGNED_READS=off: the read calls take the token alone; connect and book still need the signature", async () => {
  const a = instance({ REQUIRE_SIGNED_READS: "off" });
  const token = await a.connect();
  assert.equal((await a.bizplug.call("GET", "/v1/status", { token, signature: false })).status, 200);
  assert.equal((await a.bizplug.call("POST", "/v1/quote", { token, signature: false, body: STAY })).status, 200);
  assert.equal((await a.bizplug.call("POST", "/v1/book", { token, signature: false, body: STAY })).status, 401);
  assert.equal((await a.bizplug.call("POST", "/v1/connect", { signature: false, body: { fields: { key: "demo-key" } } })).status, 401);
  assert.equal((await a.bizplug.call("DELETE", "/v1/connect", { token, signature: false })).status, 401);
});

test("a wrong, missing or foreign token answers 401, whatever else is right", async () => {
  const a = instance();
  const other = instance();
  const token = await a.connect();
  for (const t of [undefined, "x".repeat(40), `${token}x`, await other.connect()]) {
    const r = await a.bizplug.call("GET", "/v1/status", { token: t });
    assert.equal(r.status, 401);
    assert.deepEqual(r.json, { error: { code: "unauthorized", message: "Unknown or revoked connection token." } });
  }
});

test("disconnecting ends the token and its booking links", async () => {
  const a = instance();
  const token = await a.connect({ booking_url: "https://casa-azul.example/book" });
  const quote = await a.bizplug.call("POST", "/v1/quote", { token, body: STAY });
  const link = quote.json.offer.offer.booking.direct_booking_url.slice(BASE.length);
  assert.equal((await a.bizplug.browse(link)).status, 302);
  assert.deepEqual((await a.bizplug.call("DELETE", "/v1/connect", { token })).json, { ok: true });
  assert.equal((await a.bizplug.call("GET", "/v1/status", { token })).status, 401);
  const gone = await a.bizplug.browse(link);
  assert.equal(gone.status, 404);
  assert.equal(gone.text, "This booking link has expired. Ask for the price again.");
  // A new connection of the same business is a new token.
  assert.equal((await a.bizplug.call("GET", "/v1/status", { token: await a.connect() })).status, 200);
});

test("a booking link ends a day after its quote, and no made-up link forwards anywhere", async () => {
  const a = instance();
  const token = await a.connect({ booking_url: "https://casa-azul.example/book" });
  const quote = await a.bizplug.call("POST", "/v1/quote", { token, body: STAY });
  const link = quote.json.offer.offer.booking.direct_booking_url.slice(BASE.length);
  a.time.advance(23 * 3600_000);
  assert.equal((await a.bizplug.browse(link)).status, 302);
  a.time.advance(3600_000 + 1000);
  assert.equal((await a.bizplug.browse(link)).status, 404);
  for (const made of [`/go/${"A".repeat(60)}`, `/go/${Buffer.from("https://evil.example/").toString("base64url").padEnd(60, "A")}`, `/go/${token.slice(4)}`, "/go/short", "/go/https://evil.example"]) {
    assert.equal((await a.bizplug.browse(made)).status, 404, made);
  }
});

test("on a host shared with other adapters, only paths under base_url are this adapter's", async () => {
  const a = instance({ ADAPTER_BASE_URL: "https://stays.adapters.example/harbour" });
  const raw = (path: string) => a.handle(new Request(`http://localhost${path}`));
  assert.equal((await raw("/harbour/.well-known/jwks.json")).status, 200);
  assert.deepEqual(await (await raw("/harbour")).json(), { adapter: "harbour-example", contract: "stay/1", jwks_url: "https://stays.adapters.example/harbour/.well-known/jwks.json" });
  for (const path of ["/.well-known/jwks.json", "/v1/status", "/harbourx/v1/status", "/other/v1/status", "/harbour//v1/status", "//evil.example/harbour/v1/status"]) assert.equal((await raw(path)).status, 404, path);
  const token = await a.connect({ booking_url: "https://casa-azul.example/book" });
  assert.equal((await a.bizplug.call("GET", "/v1/status", { token })).status, 200);
  const quote = await a.bizplug.call("POST", "/v1/quote", { token, body: STAY });
  assert.ok(quote.json.offer.offer.booking.direct_booking_url.startsWith("https://stays.adapters.example/harbour/go/"));
  assert.equal(quote.json.offer.offer.canonical_domain, "stays.adapters.example");
});

test("the key set and the info answer need no token and say nothing secret", async () => {
  const a = instance();
  const jwks = await a.bizplug.browse("/.well-known/jwks.json");
  assert.equal(jwks.status, 200);
  assert.deepEqual(Object.keys(jwks.json.keys[0]).sort(), ["alg", "crv", "key_ops", "kid", "kty", "use", "x"]);
  assert.match(jwks.headers.get("cache-control")!, /max-age=3600/);
  assert.deepEqual((await a.bizplug.browse("/")).json, { adapter: "harbour-example", contract: "stay/1", jwks_url: `${BASE}/.well-known/jwks.json` });
});

test("a body that is too large, not JSON or not an object is refused before anything else", async () => {
  const a = instance();
  const send = (body: string) => a.handle(new Request("http://localhost/v1/connect", { method: "POST", body, headers: { "bizplug-signature": a.bizplug.signature("POST", "/v1/connect", body) } }));
  for (const [body, message] of [[`{"fields":{"key":"${"k".repeat(70_000)}"}}`, "The body is too large."], ["not json", "The body must be JSON."], ["[1,2]", "The body must be a JSON object."], ['"text"', "The body must be a JSON object."]] as const) {
    const r = await send(body);
    assert.equal(r.status, 400);
    assert.equal((await r.json()).error.message, message);
  }
});

test("unknown paths, methods and booking ids answer 404 in stay/1's error format", async () => {
  const a = instance();
  const token = await a.connect();
  for (const [method, path] of [["GET", "/v1/nothing"], ["POST", "/v1/status"], ["GET", "/v1/quote"], ["GET", "/v1/book/has.dot"], ["GET", `/v1/book/${"a".repeat(129)}`], ["POST", "/v1/connect/token"], ["GET", "/elsewhere"]] as const) {
    const r = await a.bizplug.call(method, path, { token, ...(method === "POST" ? { body: {} } : {}) });
    assert.equal(r.status, 404, `${method} ${path}`);
    assert.equal(r.json.error.code, "not_found");
  }
  assert.equal((await a.bizplug.call("GET", `/v1/book/${"a".repeat(40)}`, { token })).json.error.message, "No such booking on this connection.");
});

test("an adapter that is slow or breaks answers 503 in time, and never passes on what went wrong", async () => {
  const cfg = loadKitConfig(env(), { id: "kit-test", tokenPrefix: "tst" });
  const kit = createKit<{ a: string }>(cfg, { store: new MemoryKv() });
  const never = new Promise<Response>(() => undefined);
  const logged: unknown[][] = [];
  const adapter: StayAdapter<{ a: string }> = {
    status: () => never,
    units: async () => {
      throw new Error("guest ana@example.com, key sk-secret");
    },
    calendar: async () => {
      throw new AdapterError("upstream_unavailable", "The booking system's rate limit was reached.", 30);
    },
    quote: async () => json(200, { state: "unknown" }),
    book: () => never,
    deadlines: { read: 30, write: 60 },
  };
  const handle = createStayApp(kit, adapter);
  const token = kit.tokens.issue({ id: kit.tokens.newId(), a: "b" });
  const call = (method: string, path: string) => handle(new Request(`http://localhost${path}`, { method, headers: { authorization: `Bearer ${token}`, "bizplug-signature": "x" }, ...(method === "POST" ? { body: "{}" } : {}) }));
  // No BizPlug key in this test: the reads are opened up to look at the deadlines alone.
  const open = createStayApp(createKit<{ a: string }>({ ...cfg, requireSignedReads: false }, { store: new MemoryKv() }), adapter);
  const read = (path: string) => open(new Request(`http://localhost${path}`, { headers: { authorization: `Bearer ${token}` } }));
  const started = performance.now();
  const slow = await read("/v1/status");
  assert.equal(slow.status, 503);
  assert.ok(performance.now() - started < 1000);
  assert.equal(slow.headers.get("retry-after"), "5");
  const original = console.error;
  console.error = (...args: unknown[]) => void logged.push(args);
  try {
    const broken = await read("/v1/units");
    assert.equal(broken.status, 503);
    assert.deepEqual(await broken.json(), { error: { code: "upstream_unavailable", message: "The adapter could not answer." } });
  } finally {
    console.error = original;
  }
  assert.ok(!JSON.stringify(logged).includes("ana@example.com") && !JSON.stringify(logged).includes("sk-secret"), "the log names the kind of error, never its text");
  const limited = await read("/v1/calendar?unit=u");
  assert.equal(limited.status, 503);
  assert.equal(limited.headers.get("retry-after"), "30");
  // connect is not offered by this adapter, and book needs a signature it does not have.
  assert.equal((await call("POST", "/v1/book")).status, 401);
  assert.equal((await handle(new Request("http://localhost/v1/connect", { method: "POST", body: "{}", headers: { "bizplug-signature": "x" } }))).status, 401);
});

test("while the store cannot be reached every call answers 503: no check is skipped, and a booking link waits too", async () => {
  const time = clock();
  const memory = new MemoryKv(time.now);
  let down = false;
  const up = <T>(work: () => Promise<T>): Promise<T> => (down ? Promise.reject(new Error("redis://user:hunter2@store.example is unreachable")) : work());
  const store: Kv = { durable: true, kind: "test", get: (k) => up(() => memory.get(k)), set: (k, v, ttl) => up(() => memory.set(k, v, ttl)), add: (k, v, ttl) => up(() => memory.add(k, v, ttl)), delete: (k) => up(() => memory.delete(k)) };
  const a = instance({}, { store, time });
  const token = await a.connect({ booking_url: "https://casa-azul.example/book" });
  const quote = await a.bizplug.call("POST", "/v1/quote", { token, body: STAY });
  const link = quote.json.offer.offer.booking.direct_booking_url.slice(BASE.length);
  const body = { method: "host_confirms", offer: quote.json.offer.signature.jws, ...STAY, guest: { name: "Ana", email: "ana@example.com" } };

  down = true;
  const logged: unknown[][] = [];
  const original = console.error;
  console.error = (...args: unknown[]) => void logged.push(args);
  try {
    for (const [method, path] of [["GET", "/v1/status"], ["GET", "/v1/units"], ["POST", "/v1/quote"], ["POST", "/v1/book"], ["DELETE", "/v1/connect"]] as const) {
      const r = await a.bizplug.call(method, path, { token, ...(method === "POST" ? { body } : {}) });
      assert.equal(r.status, 503, `${method} ${path}`);
      assert.deepEqual(r.json, { error: { code: "upstream_unavailable", message: "The adapter could not answer." } });
    }
    // A link's connection may have been disconnected meanwhile: it is not forwarded on a guess.
    time.advance(61_000);
    assert.equal((await a.bizplug.browse(link)).status, 503);
  } finally {
    console.error = original;
  }
  assert.ok(!JSON.stringify(logged).includes("hunter2"), "the store's address, with its password, is never logged");
  assert.equal(a.harbour.reservations.size, 0, "nothing was booked without the claim");

  down = false;
  assert.equal((await a.bizplug.browse(link)).status, 302);
  assert.equal((await a.bizplug.call("POST", "/v1/book", { token, body })).json.state, "requested");
});

test("an adapter says which way it connects when asked the other way", async () => {
  const cfg = loadKitConfig(env({ ADAPTER_BASE_URL: "http://127.0.0.1:8787", ADAPTER_TEST_MODE: "on" }), { id: "kit-test", tokenPrefix: "tst" });
  const none = async () => json(200, {});
  const handle = createStayApp(createKit<{ a: string }>(cfg), { status: none, units: none, calendar: none, quote: none, book: none });
  const post = (path: string) => handle(new Request(`http://localhost${path}`, { method: "POST", body: "{}", headers: { "bizplug-signature": "test" } }));
  assert.match((await (await post("/v1/connect")).json()).error.message, /sign-in, not a form/);
  assert.match((await (await post("/v1/connect/token")).json()).error.message, /form, not a redirect/);
});
