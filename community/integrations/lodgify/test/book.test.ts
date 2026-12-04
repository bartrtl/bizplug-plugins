import assert from "node:assert/strict";
import { test } from "node:test";
import { auth, BASE, fakeLodgify, lodgifyError, makeApp, secrets, STAY, type Period } from "./helpers.ts";

const GUEST = { name: "Ana Maria Silva", email: "ana@example.com", phone: "+351 912 345 678" };
const PAGE = "https://casa.example/book?in={check_in}&out={check_out}&g={guests}&u={unit}&p={property_id}";
const closed = (from: string, to: string): Period => ({ period_start: `${from}T00:00:00`, period_end: `${to}T00:00:00`, is_available: false, available: 0 });

async function quoted(app: ReturnType<typeof makeApp>, fields: Record<string, string> = {}) {
  const token = await app.connect(fields);
  const q = await app.call("POST", "/v1/quote", STAY, auth(token));
  assert.equal(q.json.state, "quoteable");
  return { token, jws: q.json.offer.signature.jws as string, offerId: q.json.offer.offer.offer_id as string, link: q.json.offer.offer.booking.direct_booking_url as string };
}
const REQUEST_ID = /^[A-Za-z0-9_-]{23,128}$/;
const enquiriesSent = (l: ReturnType<typeof fakeLodgify>) => l.calls.filter((x) => x.method === "POST" && x.path === "/v1/reservation/enquiry").length;
const bookBody = (jws: string, method: string, over: Record<string, unknown> = {}) => ({ method, offer: jws, ...STAY, guest: GUEST, ...over });

// ---------------------------------------------------------------- partner_link

test("partner_link answers the adapter's own link, which forwards to the business's page", async () => {
  const app = makeApp();
  const { token, jws, link } = await quoted(app, { booking_url: PAGE });
  const r = await app.call("POST", "/v1/book", bookBody(jws, "partner_link", { guest: undefined }), auth(token));
  // The link is the one the signed offer carries: on the adapter's own address, so BizPlug accepts it.
  assert.deepEqual(r.json, { state: "redirect", url: link });
  assert.ok(link.startsWith(`${BASE}/go/`));
  const go = await app.browse(link);
  assert.equal(go.status, 302);
  assert.equal(go.location, "https://casa.example/book?in=2027-03-12&out=2027-03-14&g=3&u=501-901&p=501");
  assert.equal(app.lodgify.to("/v1/reservation/").length, 0, "nothing is created in Lodgify");
  assert.deepEqual(app.watched.keys(), [], "and nothing is kept by the adapter");
});

test("a booking page without placeholders is opened as it is", async () => {
  const app = makeApp();
  const { link } = await quoted(app, { booking_url: "https://casa.example/reserve" });
  assert.equal((await app.browse(link)).location, "https://casa.example/reserve");
});

test("the link stops when the business disconnects, when it is not the adapter's own, and after a day", async () => {
  const app = makeApp();
  const { token, link } = await quoted(app, { booking_url: PAGE });
  assert.equal((await app.browse("/go/00000000-0000-4000-8000-000000000000")).status, 404);
  assert.equal((await app.browse("/go/not-an-id")).status, 404);
  assert.equal((await app.browse(`/go/${"A".repeat(120)}`)).status, 404);
  app.advance(23 * 3600_000);
  assert.equal((await app.browse(link)).status, 302, "still answers after the 10-minute offer");
  app.advance(2 * 3600_000);
  assert.equal((await app.browse(link)).status, 404);
  assert.ok(token);

  const other = makeApp();
  const b = await quoted(other, { booking_url: PAGE });
  await other.call("DELETE", "/v1/connect", undefined, auth(b.token));
  const gone = await other.browse(b.link);
  assert.equal(gone.status, 404);
  assert.match(gone.text, /expired/);
});

test("only the adapter can make a link, and a link made by any instance is forwarded by any other", async () => {
  const lodgify = fakeLodgify();
  const deployment = secrets();
  const app = makeApp(lodgify, deployment);
  const { link, offerId } = await quoted(app, { booking_url: PAGE });
  // A second instance of the deployment, which never saw the quote and shares no store, forwards the guest.
  const elsewhere = makeApp(lodgify, deployment);
  assert.equal((await elsewhere.browse(link)).location, "https://casa.example/book?in=2027-03-12&out=2027-03-14&g=3&u=501-901&p=501");
  // One character changed, anywhere in it: not a link.
  const id = link.slice(link.lastIndexOf("/") + 1);
  for (const at of [0, 8, Math.floor(id.length / 2), id.length - 1]) {
    const changed = id.slice(0, at) + (id[at] === "A" ? "B" : "A") + id.slice(at + 1);
    assert.equal((await app.browse(`/go/${changed}`)).status, 404, String(at));
  }
  // Something else the adapter sealed (the offer's id) is not a link either: each use has its own key.
  assert.equal((await app.browse(`/go/${offerId}`)).status, 404);
  // Another deployment's link is not this one's.
  const stranger = makeApp(lodgify);
  assert.equal((await stranger.browse(link)).status, 404);
  const theirs = await quoted(stranger, { booking_url: "https://evil.example/phish" });
  assert.equal((await app.browse(theirs.link)).status, 404);
});

test("a placeholder cannot change the address: values are encoded", async () => {
  const app = makeApp();
  const token = await app.connect({ booking_url: "https://casa.example/{unit}/book#{check_in}" });
  const q = await app.call("POST", "/v1/quote", STAY, auth(token));
  const go = await app.browse(q.json.offer.offer.booking.direct_booking_url);
  assert.equal(go.location, "https://casa.example/501-901/book#2027-03-12");
});

test("partner_link is refused when the business gave no booking page", async () => {
  const app = makeApp();
  const { token, jws } = await quoted(app);
  const r = await app.call("POST", "/v1/book", bookBody(jws, "partner_link"), auth(token));
  assert.equal(r.status, 400);
  assert.match(r.json.error.message, /does not allow/);
});

// ---------------------------------------------------------------- host_confirms

test("host_confirms puts one enquiry in the host's Lodgify inbox", async () => {
  const lodgify = fakeLodgify();
  const app = makeApp(lodgify);
  const { token, jws } = await quoted(app);
  const r = await app.call("POST", "/v1/book", bookBody(jws, "host_confirms"), auth(token));
  assert.equal(r.json.state, "requested");
  // The request's id is the adapter's own: Lodgify's enquiry number with a tag made for this connection.
  assert.match(r.json.id, REQUEST_ID);
  assert.notEqual(r.json.id, "7001");
  const sent = lodgify.calls.filter((c) => c.method === "POST" && c.path === "/v1/reservation/enquiry");
  assert.equal(sent.length, 1);
  assert.deepEqual(sent[0].body, {
    arrival: "2027-03-12",
    departure: "2027-03-14",
    property_id: 501,
    room_type_id: 901,
    guest_breakdown: { adults: 2, children: 1 },
    guest: { guest_name: { first_name: "Ana Maria", last_name: "Silva" }, email: "ana@example.com", phone: "+351 912 345 678" },
    source_text: "BizPlug plug-in: booking request. Quoted 293.05 EUR for 2027-03-12 to 2027-03-14.",
  });
  // All the adapter keeps is that this quote became that request: nothing of the guest, the stay or the price.
  const kept = app.watched.keys();
  assert.equal(kept.length, 1);
  assert.match(kept[0], /^request:[A-Za-z0-9_-]{22}$/);
  assert.deepEqual([...app.watched.kept.values()].filter((v) => v !== "1"), [r.json.id]);
  const text = app.watched.text();
  for (const word of ["Ana", "ana@example.com", "912", "2027-03-12", "29305", "lodgify-key"]) assert.ok(!text.includes(word), word);
});

test("a request made by one instance is answered by any other, with nothing kept about it", async () => {
  const lodgify = fakeLodgify();
  const deployment = secrets();
  const a = makeApp(lodgify, deployment);
  const { token, jws } = await quoted(a);
  // The quote came from one instance; another one, with its own memory and an empty store, books it.
  const b = makeApp(lodgify, deployment);
  const r = await b.call("POST", "/v1/book", bookBody(jws, "host_confirms"), auth(token));
  assert.equal(r.json.state, "requested");
  // And a third, which saw neither the quote nor the booking, says how the request stands.
  const c = makeApp(lodgify, deployment);
  assert.deepEqual((await c.call("GET", `/v1/book/${r.json.id}`, undefined, auth(token))).json, { state: "requested", id: r.json.id });
  assert.equal(enquiriesSent(lodgify), 1);
});

test("with a shared store, the same quote sent to two instances makes one enquiry", async () => {
  const lodgify = fakeLodgify();
  const deployment = secrets();
  const a = makeApp(lodgify, deployment);
  const b = makeApp(lodgify, deployment, undefined, { store: a.store });
  const { token, jws } = await quoted(a);
  const [ra, rb] = await Promise.all([a.call("POST", "/v1/book", bookBody(jws, "host_confirms"), auth(token)), b.call("POST", "/v1/book", bookBody(jws, "host_confirms"), auth(token))]);
  // One made it; the other is told to come back, and then gets the same request.
  assert.deepEqual([ra.status, rb.status].sort(), [200, 503]);
  const id = (ra.status === 200 ? ra : rb).json.id;
  assert.deepEqual((await b.call("POST", "/v1/book", bookBody(jws, "host_confirms"), auth(token))).json, { state: "requested", id });
  assert.deepEqual((await a.call("POST", "/v1/book", bookBody(jws, "host_confirms"), auth(token))).json, { state: "requested", id });
  assert.equal(enquiriesSent(lodgify), 1);
});

test("the same quote booked twice makes one enquiry, also after the quote's ten minutes", async () => {
  const lodgify = fakeLodgify();
  const app = makeApp(lodgify);
  const { token, jws } = await quoted(app);
  const a = await app.call("POST", "/v1/book", bookBody(jws, "host_confirms"), auth(token));
  const b = await app.call("POST", "/v1/book", bookBody(jws, "host_confirms"), auth(token));
  app.advance(30 * 60_000);
  const c = await app.call("POST", "/v1/book", bookBody(jws, "host_confirms"), auth(token));
  assert.match(a.json.id, REQUEST_ID);
  assert.deepEqual([b.json, c.json], [a.json, a.json]);
  assert.equal(enquiriesSent(lodgify), 1);
});

test("two calls at the same moment make one enquiry", async () => {
  let release!: () => void;
  const gate = new Promise<void>((r) => (release = r));
  const lodgify = fakeLodgify({ on: async (c) => { if (c.method === "POST" && c.path === "/v1/reservation/enquiry") await gate; return undefined; } });
  const app = makeApp(lodgify);
  const { token, jws } = await quoted(app);
  const first = app.call("POST", "/v1/book", bookBody(jws, "host_confirms"), auth(token));
  await new Promise((r) => setTimeout(r, 20));
  const second = await app.call("POST", "/v1/book", bookBody(jws, "host_confirms"), auth(token));
  assert.equal(second.status, 503);
  assert.equal(second.headers.get("retry-after"), "5");
  release();
  const made = (await first).json;
  assert.equal(made.state, "requested");
  assert.deepEqual((await app.call("POST", "/v1/book", bookBody(jws, "host_confirms"), auth(token))).json, made);
  assert.equal(enquiriesSent(lodgify), 1);
});

test("a one-word name is sent as a first name, and the phone is optional", async () => {
  const lodgify = fakeLodgify();
  const app = makeApp(lodgify);
  const { token, jws } = await quoted(app);
  await app.call("POST", "/v1/book", bookBody(jws, "host_confirms", { guest: { name: "  Cher\n", email: "cher@example.com" } }), auth(token));
  const sent = lodgify.calls.find((c) => c.method === "POST" && c.path === "/v1/reservation/enquiry")!;
  assert.deepEqual((sent.body as { guest: unknown }).guest, { guest_name: { first_name: "Cher" }, email: "cher@example.com" });
});

test("a stay taken since the quote answers 409, and nothing is sent", async () => {
  let taken = false;
  const lodgify = fakeLodgify({ periods: (from, to) => (taken ? [closed(from, "2027-03-20")] : [{ period_start: from, period_end: to, is_available: true }]) });
  const app = makeApp(lodgify);
  const { token, jws } = await quoted(app);
  taken = true;
  const r = await app.call("POST", "/v1/book", bookBody(jws, "host_confirms"), auth(token));
  assert.equal(r.status, 409);
  assert.equal(r.json.error.code, "unavailable");
  assert.equal(lodgify.calls.filter((x) => x.method === "POST").length, 0);
  // The check reads through the day of departure, so the last night is not the last day of the answer.
  const last = lodgify.to("/v1/availability/").at(-1)!;
  assert.deepEqual([last.query.get("periodStart"), last.query.get("periodEnd")], ["2027-03-12", "2027-03-14"]);
});

test("Lodgify refusing the enquiry answers 503 or 409, and the quote can be tried again", async () => {
  let refuse: number | string | null = 940;
  const lodgify = fakeLodgify({ on: (c) => (c.method === "POST" && c.path === "/v1/reservation/enquiry" && refuse !== null ? lodgifyError(400, refuse) : undefined) });
  const app = makeApp(lodgify);
  const { token, jws } = await quoted(app);
  const a = await app.call("POST", "/v1/book", bookBody(jws, "host_confirms"), auth(token));
  assert.equal(a.status, 503);
  refuse = "PropertyNotAvailable";
  const b = await app.call("POST", "/v1/book", bookBody(jws, "host_confirms"), auth(token));
  assert.equal(b.status, 409);
  refuse = null;
  const c = await app.call("POST", "/v1/book", bookBody(jws, "host_confirms"), auth(token));
  assert.equal(c.json.state, "requested");
  assert.match(c.json.id, REQUEST_ID);
});

test("when Lodgify does not answer, the quote waits two minutes before it may be sent again", async () => {
  let down = true;
  const lodgify = fakeLodgify({ on: (c) => { if (down && c.method === "POST" && c.path === "/v1/reservation/enquiry") throw new Error("timeout"); return undefined; } });
  const app = makeApp(lodgify);
  const { token, jws } = await quoted(app);
  assert.equal((await app.call("POST", "/v1/book", bookBody(jws, "host_confirms"), auth(token))).status, 503);
  down = false;
  const soon = await app.call("POST", "/v1/book", bookBody(jws, "host_confirms"), auth(token));
  assert.equal(soon.status, 503, "the first request may have reached Lodgify");
  assert.equal(lodgify.calls.filter((x) => x.method === "POST").length, 1);
  app.advance(2 * 60_000 + 1000);
  assert.equal((await app.call("POST", "/v1/book", bookBody(jws, "host_confirms"), auth(token))).json.state, "requested");
  assert.equal(lodgify.calls.filter((x) => x.method === "POST").length, 2);
});

test("an answer that does not say whether the enquiry exists keeps the quote from being sent twice", async () => {
  for (const answer of [() => new Response("oops", { status: 500 }), () => new Response(JSON.stringify({ id: 7001 }), { status: 201 }), () => new Response("", { status: 201 })]) {
    let odd = true;
    const lodgify = fakeLodgify({ on: (c) => (odd && c.method === "POST" && c.path === "/v1/reservation/enquiry" ? answer() : undefined) });
    const app = makeApp(lodgify);
    const { token, jws } = await quoted(app);
    assert.equal((await app.call("POST", "/v1/book", bookBody(jws, "host_confirms"), auth(token))).status, 503);
    odd = false;
    assert.equal((await app.call("POST", "/v1/book", bookBody(jws, "host_confirms"), auth(token))).status, 503);
    assert.equal(lodgify.calls.filter((x) => x.method === "POST").length, 1);
  }
});

test("when the availability check fails before anything was sent, the quote can be tried again at once", async () => {
  let down = true;
  const lodgify = fakeLodgify({ on: (c) => { if (down && c.path.startsWith("/v1/availability/") && c.query.get("periodEnd") === "2027-03-14") throw new Error("timeout"); return undefined; } });
  const app = makeApp(lodgify);
  const { token, jws } = await quoted(app);
  assert.equal((await app.call("POST", "/v1/book", bookBody(jws, "host_confirms"), auth(token))).status, 503);
  down = false;
  assert.equal((await app.call("POST", "/v1/book", bookBody(jws, "host_confirms"), auth(token))).json.state, "requested");
});

test("book checks the offer, the stay, the guest and the signature", async () => {
  const app = makeApp();
  const { token, jws } = await quoted(app);
  const book = (over: Record<string, unknown>, headers = auth(token)) => app.call("POST", "/v1/book", bookBody(jws, "host_confirms", over), headers);
  assert.equal((await book({ method: "bizplug_checkout" })).status, 400);
  assert.equal((await book({ method: undefined })).status, 400);
  assert.equal((await book({ offer: "not.a.jws" })).status, 400);
  assert.equal((await book({ offer: `${jws.slice(0, -4)}AAAA` })).status, 400);
  assert.equal((await book({ check_out: "2027-03-15" })).status, 400);
  assert.equal((await book({ adults: 3 })).status, 400);
  assert.equal((await book({ unit: "502-903" })).status, 400);
  assert.equal((await book({ guest: undefined })).status, 400);
  assert.equal((await book({ guest: { name: "Ana", email: "not-an-email" } })).status, 400);
  assert.equal((await book({ guest: { name: " ", email: "ana@example.com" } })).status, 400);
  assert.equal((await book({ guest: "Ana" })).status, 400);
  assert.equal((await book({}, {} as never)).status, 401);
  assert.equal(app.lodgify.calls.filter((x) => x.method === "POST").length, 0);

  const unsigned = await app.handle(new Request("http://localhost/v1/book", { method: "POST", headers: auth(token), body: JSON.stringify(bookBody(jws, "host_confirms")) }));
  assert.equal(unsigned.status, 401);

  // Another business's token cannot use this quote: the offer names, sealed, the connection it was made for.
  const other = await app.connect();
  const theirs = await book({}, auth(other));
  assert.equal(theirs.status, 400);
  assert.match(theirs.json.error.message, /not a quote for this connection/);
  // A signed answer that is not a quote (the stay was unavailable) cannot be booked.
  const full = makeApp(fakeLodgify({ periods: (from, to) => [closed(from, to)] }));
  const t2 = await full.connect();
  const no = await full.call("POST", "/v1/quote", STAY, auth(t2));
  assert.equal(no.json.state, "unavailable");
  assert.equal((await full.call("POST", "/v1/book", bookBody(no.json.offer.signature.jws, "host_confirms"), auth(t2))).status, 400);
  // An offer signed by another deployment's key is nobody's quote here.
  const stranger = makeApp();
  const s = await quoted(stranger);
  assert.equal((await book({ offer: s.jws })).status, 400);

  app.advance(11 * 60_000);
  const late = await book({});
  assert.equal(late.status, 400);
  assert.match(late.json.error.message, /expired/);
});

// ---------------------------------------------------------------- after the request

test("the state of a request is what the host did in Lodgify", async () => {
  const lodgify = fakeLodgify();
  const app = makeApp(lodgify);
  const { token, jws } = await quoted(app);
  const { id } = (await app.call("POST", "/v1/book", bookBody(jws, "host_confirms"), auth(token))).json;
  const state = async () => (await app.call("GET", `/v1/book/${id}`, undefined, auth(token))).json;
  assert.deepEqual(await state(), { state: "requested", id });
  lodgify.enquiries[7001].status = "Declined";
  assert.deepEqual(await state(), { state: "declined", id });
  lodgify.enquiries[7001] = { status: "Open", upgraded_booking_id: 8800 };
  lodgify.bookings[8800] = { status: "Open" };
  assert.deepEqual(await state(), { state: "requested", id });
  lodgify.bookings[8800] = { status: "Tentative" };
  assert.deepEqual(await state(), { state: "requested", id });
  lodgify.bookings[8800] = { status: "Booked" };
  assert.deepEqual(await state(), { state: "confirmed", id, reservation_id: "8800" });
  lodgify.bookings[8800] = { status: "Declined" };
  assert.deepEqual(await state(), { state: "declined", id });
  delete lodgify.enquiries[7001];
  assert.equal((await app.call("GET", `/v1/book/${id}`, undefined, auth(token))).status, 404);
});

test("a request is not a hold: nothing to confirm or release, and only its own connection sees it", async () => {
  const app = makeApp();
  const { token, jws } = await quoted(app);
  const { id } = (await app.call("POST", "/v1/book", bookBody(jws, "host_confirms"), auth(token))).json;
  const confirm = await app.call("POST", `/v1/book/${id}/confirm`, { payment: { provider: "stripe", reference: "pi_1", amount: 29305, currency: "EUR" } }, auth(token));
  assert.equal(confirm.status, 400);
  assert.match(confirm.json.error.message, /not a hold/);
  assert.equal((await app.call("DELETE", `/v1/book/${id}`, undefined, auth(token))).status, 400);
  assert.equal((await app.call("GET", "/v1/book/999999", undefined, auth(token))).status, 404);
  assert.equal((await app.call("GET", "/v1/book/00000000-0000-4000-8000-000000000000", undefined, auth(token))).status, 404);
  assert.equal((await app.call("GET", "/v1/book/abc", undefined, auth(token))).status, 404);
  const other = await app.connect();
  assert.equal((await app.call("GET", `/v1/book/${id}`, undefined, auth(other))).status, 404);
  assert.equal((await app.call("DELETE", `/v1/book/${id}`, undefined, auth(other))).status, 404);
});
