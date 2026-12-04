/**
 * Booking: the link to the business's own page, a request the host confirms, and a hold that BizPlug's checkout
 * pays. Nothing of a booking is stored: its id says which reservation it is, and Guesty says how it stands.
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import { auth, CLIENT_ID, CLIENT_SECRET, fakeGuesty, gate, GUEST, logged, makeApp, NOW, PAYMENT, payloadOf, secrets, STAY, tapped, UNIT } from "./helpers.ts";

type App = ReturnType<typeof makeApp>;
const BOOKING_ID = /^[A-Za-z0-9_-]{23,128}$/;
/** Guesty's call that makes a reservation from a quote. */
const RESERVE = "/v1/reservations-v3/quote";
const RECORD = "/v1/payments/record";
const QUOTE_ID = "675893fc754a15b1234cf325";
const PAGE = "https://book.azul.example/properties/{unit}?checkIn={check_in}&checkOut={check_out}&minOccupancy={guests}";
const CONFIRMED = { state: "confirmed", reservation_id: "GY-TEST01" };

const quoteOf = async (app: App, token: string) => (await app.call("POST", "/v1/quote", STAY, auth(token))).json.offer as { offer: Record<string, any>; signature: { jws: string } };
const book = (app: App, token: string, jws: unknown, method = "bizplug_checkout", over: Record<string, unknown> = {}) => app.call("POST", "/v1/book", { method, offer: jws, ...STAY, guest: GUEST, ...over }, auth(token));
/** A hold made on `app`, with Guesty's own id of the reservation behind it. */
async function holdOn(app: App, token: string) {
  const r = await book(app, token, (await quoteOf(app, token)).signature.jws);
  assert.equal(r.json.state, "held");
  return { id: r.json.id as string, hold_until: r.json.hold_until as string, reservationId: [...app.guesty.reservations.keys()].at(-1)! };
}
const confirm = (app: App, token: string, id: string, payment: unknown = PAYMENT) => app.call("POST", `/v1/book/${id}/confirm`, { payment }, auth(token));
const release = (app: App, token: string, id: string) => app.call("DELETE", `/v1/book/${id}`, undefined, auth(token));
const stateOf = async (app: App, token: string, id: string) => (await app.call("GET", `/v1/book/${id}`, undefined, auth(token))).json;

// ---------------------------------------------------------------- the booking link

test("book partner_link: answers the quote's own link, makes nothing in Guesty and keeps nothing", async () => {
  const a = makeApp();
  const t = await a.connect({ booking_url: "https://book.azul.example/stay" });
  const offer = await quoteOf(a, t);
  const r = await book(a, t, offer.signature.jws, "partner_link");
  assert.deepEqual(r.json, { state: "redirect", url: offer.offer.booking.direct_booking_url });
  assert.match(r.json.url, /^https:\/\/guesty\.adapter\.example\/go\/[A-Za-z0-9_-]{40,}$/);
  // A link needs no guest.
  assert.equal((await a.call("POST", "/v1/book", { method: "partner_link", offer: offer.signature.jws, ...STAY }, auth(t))).json.state, "redirect");
  const go = await a.browse(r.json.url);
  assert.equal(go.status, 302);
  assert.equal(go.location, `https://book.azul.example/stay?unit=${UNIT}&check_in=2027-03-12&check_out=2027-03-15&adults=2&children=1&guests=3`);
  assert.equal(a.guesty.to("/reservations-v3").length, 0);
  assert.deepEqual(a.watched.kinds(), ["token"]);
  // After the quote's ten minutes the link is no longer handed out. One handed out before still forwards.
  a.advance(11 * 60_000);
  const late = await book(a, t, offer.signature.jws, "partner_link");
  assert.equal(late.status, 400);
  assert.match(late.json.error.message, /The quote has expired; ask for a new one/);
  assert.equal((await a.browse(r.json.url)).status, 302);
});

test("book partner_link: a business without a booking page offers no link", async () => {
  const a = makeApp();
  const t = await a.connect();
  const offer = await quoteOf(a, t);
  assert.deepEqual(offer.offer.booking, { checkout: ["bizplug_checkout", "host_confirms"] });
  const r = await book(a, t, offer.signature.jws, "partner_link");
  assert.equal(r.status, 400);
  assert.match(r.json.error.message, /This quote does not allow that method/);
});

test("/go: forwards for a day to the page the business saved, and only a link this adapter sealed", async () => {
  const guesty = fakeGuesty();
  const deployment = secrets();
  const a = makeApp(guesty, deployment);
  const t = await a.connect({ booking_url: PAGE });
  const offer = await quoteOf(a, t);
  const link = offer.offer.booking.direct_booking_url as string;
  // The placeholders are filled with the stay.
  const target = `https://book.azul.example/properties/${UNIT}?checkIn=2027-03-12&checkOut=2027-03-15&minOccupancy=3`;
  const first = await a.browse(link);
  assert.equal(first.status, 302);
  assert.equal(first.location, target);
  // Another instance of the deployment forwards it too, with nothing shared but the secret key: no link is stored.
  const b = makeApp(guesty, deployment);
  assert.equal((await b.browse(link)).location, target);
  assert.deepEqual(a.watched.kinds(), ["token"]);
  // Nobody else makes one: a changed character, the offer's id (sealed for another use), made-up text.
  const id = link.slice(link.lastIndexOf("/") + 1);
  const changed = id.slice(0, -1) + (id.at(-1) === "A" ? "B" : "A");
  for (const path of [`/go/${changed}`, `/go/${offer.offer.offer_id}`, `/go/${"x".repeat(60)}`, `/go/${encodeURIComponent("https://evil.example/phish")}${"x".repeat(40)}`, "/go/short", "/go/"]) {
    const r = await a.browse(path);
    assert.equal(r.status, 404, path);
    assert.equal(r.location, null, path);
  }
  // Another deployment does not forward this one's links.
  assert.equal((await makeApp(guesty).browse(link)).status, 404);
  // 23 hours on it still forwards; a day after the quote it has expired.
  a.advance(23 * 3600_000);
  assert.equal((await a.browse(link)).status, 302);
  a.advance(2 * 3600_000);
  const expired = await a.browse(link);
  assert.equal(expired.status, 404);
  assert.match(expired.text, /This booking link has expired/);
});

test("/go: a business's links stop forwarding when it disconnects, on every instance that shares the store", async () => {
  const guesty = fakeGuesty();
  const deployment = secrets();
  const a = makeApp(guesty, deployment);
  const b = makeApp(guesty, deployment, undefined, { store: a.store, now: a.clock });
  const t = await a.connect({ booking_url: "https://book.azul.example/stay" });
  const link = (await quoteOf(a, t)).offer.booking.direct_booking_url as string;
  assert.equal((await b.browse(link)).status, 302);
  await a.call("DELETE", "/v1/connect", undefined, auth(t));
  const gone = await a.browse(link);
  assert.equal(gone.status, 404, "after disconnecting, the link is dead");
  assert.match(gone.text, /expired/);
  // The other instance saw it forward a moment ago: it asks the store again within a minute.
  a.advance(61_000);
  assert.equal((await b.browse(link)).status, 404);
});

// ---------------------------------------------------------------- a request the host confirms

test("book host_confirms: an inquiry in the host's Guesty, once per quote, and nothing of the guest kept", async () => {
  const a = makeApp();
  const t = await a.connect();
  const offer = await quoteOf(a, t);
  const req = await book(a, t, offer.signature.jws, "host_confirms");
  assert.equal(req.status, 200);
  assert.equal(req.json.state, "requested");
  assert.deepEqual(Object.keys(req.json).sort(), ["id", "state"]);
  assert.match(req.json.id, BOOKING_ID);
  const sent = a.guesty.to(RESERVE);
  assert.equal(sent.length, 1);
  assert.deepEqual(sent[0].body, {
    quoteId: QUOTE_ID,
    ratePlanId: "66df0a57a26418df2310812f",
    status: "inquiry",
    guest: { firstName: "Ana", lastName: "Maria Silva", email: "ana@example.com", phones: ["+351 912 000 111"] },
    ignoreCalendar: false,
    ignoreTerms: false,
    ignoreBlocks: false,
    origin: "BizPlug",
  });
  const [reservationId] = [...a.guesty.reservations.keys()];
  assert.notEqual(req.json.id, reservationId, "the booking id is not Guesty's own id");
  assert.deepEqual(await stateOf(a, t, req.json.id), { state: "requested" });
  // What is kept: that this quote became a booking. Sealed, with nothing of the guest, the stay or the price in it.
  assert.deepEqual(a.watched.kinds(), ["made", "token"]);
  const stored = a.watched.text();
  for (const text of [GUEST.name, "Silva", GUEST.email, GUEST.phone, "2027-03-12", "43912", CLIENT_SECRET, reservationId, req.json.id, QUOTE_ID]) assert.ok(!stored.includes(text), text);
  // Asked again, also long after the quote's ten minutes: the same request, and still one inquiry.
  assert.deepEqual((await book(a, t, offer.signature.jws, "host_confirms")).json, req.json);
  a.advance(30 * 60_000);
  assert.deepEqual((await book(a, t, offer.signature.jws, "host_confirms")).json, req.json);
  assert.equal(a.guesty.to(RESERVE).length, 1);
});

test("book: the guest's name is split for Guesty, a single name gets a dash, and a guest needs a name and an email", async () => {
  const a = makeApp();
  const t = await a.connect();
  const send = async (guest: unknown) => {
    const r = await book(a, t, (await quoteOf(a, t)).signature.jws, "host_confirms", { guest });
    return { r, sent: (a.guesty.to(RESERVE).at(-1)?.body as { guest?: unknown } | undefined)?.guest };
  };
  assert.deepEqual((await send({ name: "Ana Maria Silva", email: "ana@example.com" })).sent, { firstName: "Ana", lastName: "Maria Silva", email: "ana@example.com", phones: [] });
  assert.deepEqual((await send({ name: "  Cher ", email: " cher@example.com ", phone: " +1 555 0100 " })).sent, { firstName: "Cher", lastName: "-", email: "cher@example.com", phones: ["+1 555 0100"] });
  const made = a.guesty.to(RESERVE).length;
  for (const guest of [undefined, {}, { name: "Ana" }, { email: "ana@example.com" }, { name: " ", email: "ana@example.com" }, { name: "Ana", email: "ana" }, { name: "Ana", email: "ana@example" }, { name: 7, email: "ana@example.com" }]) {
    const { r } = await send(guest);
    assert.equal(r.status, 400, JSON.stringify(guest));
    assert.match(r.json.error.message, /guest\.(name is required|email must be an email address)/);
  }
  assert.equal(a.guesty.to(RESERVE).length, made, "no reservation without a guest");
});

test("a request reads as Guesty has it: requested, confirmed with Guesty's code, declined", async () => {
  const a = makeApp();
  const t = await a.connect();
  const req = (await book(a, t, (await quoteOf(a, t)).signature.jws, "host_confirms")).json;
  const [reservationId] = [...a.guesty.reservations.keys()];
  const when = async (guestyStatus: string | null) => {
    if (guestyStatus === null) a.guesty.reservations.delete(reservationId);
    else a.guesty.reservations.set(reservationId, guestyStatus);
    return stateOf(a, t, req.id);
  };
  for (const st of ["inquiry", "awaiting_payment", "reserved"]) assert.deepEqual(await when(st), { state: "requested" }, st);
  for (const st of ["confirmed", "checked_in", "checked_out", "completed", "Confirmed"]) assert.deepEqual(await when(st), CONFIRMED, st);
  for (const st of ["declined", "canceled", "expired", "closed"]) assert.deepEqual(await when(st), { state: "declined" }, st);
  assert.deepEqual(await when(null), { state: "declined" }, "Guesty no longer has it");
});

test("a booking is its own connection's: no other token opens it, and Guesty's own id is not a booking id", async () => {
  const a = makeApp();
  const t = await a.connect();
  const other = await a.connect();
  const req = (await book(a, t, (await quoteOf(a, t)).signature.jws, "host_confirms")).json;
  const hold = await holdOn(a, t);
  const [requestReservation] = [...a.guesty.reservations.keys()];
  // A request is not a hold: it is neither paid nor released here.
  const paid = await confirm(a, t, req.id);
  assert.equal(paid.status, 400);
  assert.match(paid.json.error.message, /Only a hold made for BizPlug's checkout is confirmed/);
  const let_go = await release(a, t, req.id);
  assert.equal(let_go.status, 400);
  assert.match(let_go.json.error.message, /Only a hold made for BizPlug's checkout is released/);
  const before = a.guesty.calls.length;
  const changed = hold.id.slice(0, -1) + (hold.id.at(-1) === "A" ? "B" : "A");
  for (const id of [requestReservation, hold.reservationId, "bizplug-test-unknown-hold", "x".repeat(128), changed]) {
    for (const r of [await stateOf(a, t, id), (await release(a, t, id)).json, (await confirm(a, t, id)).json]) assert.deepEqual(r, { error: { code: "not_found", message: "No such booking on this connection." } }, id);
  }
  // Another connection of the same Guesty account, which could read the reservation in Guesty, does not get it here.
  for (const id of [req.id, hold.id]) assert.equal((await a.call("GET", `/v1/book/${id}`, undefined, auth(other))).status, 404);
  assert.equal((await confirm(a, other, hold.id)).status, 404);
  assert.equal((await release(a, other, hold.id)).status, 404);
  assert.equal(a.guesty.calls.length, before, "Guesty was asked nothing for any of them");
  assert.equal(a.guesty.reservations.get(hold.reservationId), "reserved");
});

// ---------------------------------------------------------------- a hold, and its payment

test("book bizplug_checkout: a 12-hour hold, confirmed once and its payment recorded once", async () => {
  const a = makeApp();
  const t = await a.connect();
  const offer = await quoteOf(a, t);
  const hold = await book(a, t, offer.signature.jws);
  assert.equal(hold.status, 200);
  assert.equal(hold.json.state, "held");
  assert.match(hold.json.id, BOOKING_ID);
  assert.equal(Date.parse(hold.json.hold_until) - NOW, 12 * 3600_000, "a 12-hour hold, released by BizPlug");
  assert.match(hold.json.hold_until, /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z$/);
  const reserved = a.guesty.to(RESERVE).at(-1)!.body as Record<string, unknown>;
  assert.equal(reserved.status, "reserved");
  assert.equal(reserved.reservedUntil, 12);
  assert.equal(reserved.quoteId, QUOTE_ID);
  const [reservationId] = [...a.guesty.reservations.keys()];
  const id = hold.json.id as string;
  assert.deepEqual(await stateOf(a, t, id), { state: "held", hold_until: hold.json.hold_until });
  // Only the quoted total in the quoted currency: checked against what this adapter signed, not against the request.
  for (const payment of [{ ...PAYMENT, amount: 100 }, { ...PAYMENT, amount: 43913 }, { ...PAYMENT, currency: "EUR" }]) {
    const r = await confirm(a, t, id, payment);
    assert.equal(r.status, 400, "only the quoted total");
    assert.match(r.json.error.message, /The payment is not the quoted total/);
  }
  for (const payment of [null, "paid", {}, { ...PAYMENT, provider: "paypal" }, { ...PAYMENT, reference: "" }, { ...PAYMENT, reference: "x".repeat(129) }, { ...PAYMENT, amount: 439.12 }, { ...PAYMENT, amount: -1 }, { ...PAYMENT, amount: "43912" }, { ...PAYMENT, currency: 840 }]) {
    const r = await confirm(a, t, id, payment);
    assert.equal(r.status, 400, JSON.stringify(payment));
    assert.match(r.json.error.message, /payment needs provider, reference, amount \(minor units\) and currency/);
  }
  assert.equal((await a.call("POST", `/v1/book/${id}/confirm`, {}, auth(t))).status, 400, "no payment at all");
  assert.equal(a.guesty.reservations.get(reservationId), "reserved");
  const [c1, c2] = await Promise.all([confirm(a, t, id), confirm(a, t, id)]);
  assert.deepEqual(c1.json, CONFIRMED);
  assert.deepEqual(c2.json, c1.json);
  assert.equal(a.guesty.reservations.get(reservationId), "confirmed");
  const records = a.guesty.to(RECORD);
  assert.equal(records.length, 1, "recorded once");
  assert.deepEqual(records[0].body, { reservationId, amount: 439.12, paymentMethod: { method: "OTHER" }, note: "Paid in BizPlug checkout (stripe pi_3QxBizPlug0001)." });
  assert.deepEqual(a.guesty.to("/status").map((c) => c.body), [{ status: "confirmed" }]);
  assert.deepEqual(await stateOf(a, t, id), CONFIRMED);
  // Asked again later: the same answer, and Guesty is not touched.
  const calls = a.guesty.calls.length;
  assert.deepEqual((await confirm(a, t, id)).json, CONFIRMED);
  assert.equal(a.guesty.calls.length, calls);
  // The hold belongs to the first payment reported for it, and a paid hold is not released.
  const second = await confirm(a, t, id, { ...PAYMENT, reference: "pi_another" });
  assert.equal(second.status, 400);
  assert.match(second.json.error.message, /This booking was confirmed with another payment/);
  const undo = await release(a, t, id);
  assert.equal(undo.status, 400);
  assert.match(undo.json.error.message, /This booking is confirmed and paid; cancel it in Guesty/);
  assert.equal(a.guesty.reservations.get(reservationId), "confirmed");
  // What is kept: the quote became a booking, and the hold was paid. Sealed: no guest, no price, no payment
  // reference, no reservation to read.
  assert.deepEqual(a.watched.kinds(), ["made", "paid", "token"]);
  const stored = a.watched.text();
  for (const text of [GUEST.name, GUEST.email, GUEST.phone, "2027-03-12", "43912", PAYMENT.reference, "GY-TEST01", reservationId, id, CLIENT_SECRET]) assert.ok(!stored.includes(text), text);
});

test("release: an unpaid hold is cancelled in Guesty, once, and cannot be paid afterwards", async () => {
  const a = makeApp();
  const t = await a.connect();
  const hold = await holdOn(a, t);
  assert.deepEqual((await release(a, t, hold.id)).json, { state: "released" });
  assert.equal(a.guesty.reservations.get(hold.reservationId), "canceled");
  assert.deepEqual(a.guesty.to("/status").map((c) => c.body), [{ status: "canceled", canceledBy: "GUEST", cancellationReason: "Payment not completed in BizPlug checkout" }]);
  // Again: the same answer, and Guesty is not told twice.
  assert.deepEqual((await release(a, t, hold.id)).json, { state: "released" });
  assert.equal(a.guesty.to("/status").length, 1);
  assert.deepEqual(await stateOf(a, t, hold.id), { state: "released" });
  const late = await confirm(a, t, hold.id);
  assert.equal(late.status, 409, "a released hold cannot be paid");
  assert.deepEqual(late.json, { error: { code: "unavailable", message: "The hold had expired or was released before the payment." } });
  assert.equal(a.guesty.to(RECORD).length, 0);
  // Nothing is kept about the release, and the refused payment left no mark.
  assert.deepEqual(a.watched.kinds(), ["made", "token"]);
});

test("a hold reads as Guesty has it: confirmed when the host confirmed it by hand, released once its time is up", async () => {
  const a = makeApp();
  const t = await a.connect();
  const hold = await holdOn(a, t);
  // The host confirmed it in Guesty: it reads confirmed, and is no longer this adapter's to cancel.
  a.guesty.reservations.set(hold.reservationId, "confirmed");
  assert.deepEqual(await stateOf(a, t, hold.id), CONFIRMED);
  const r = await release(a, t, hold.id);
  assert.equal(r.status, 400);
  assert.match(r.json.error.message, /Guesty has this booking as confirmed; cancel it in Guesty/);
  assert.equal(a.guesty.to("/status").length, 0);
  // A hold again: held until its end, released from then on, whatever Guesty still says.
  a.guesty.reservations.set(hold.reservationId, "reserved");
  a.advance(12 * 3600_000 - 1000);
  assert.deepEqual(await stateOf(a, t, hold.id), { state: "held", hold_until: hold.hold_until });
  a.advance(1000);
  assert.deepEqual(await stateOf(a, t, hold.id), { state: "released" });
  // Guesty let it go: it reads released, and cannot be paid.
  for (const st of ["expired", "canceled", "declined", "inquiry"]) {
    a.guesty.reservations.set(hold.reservationId, st);
    assert.deepEqual(await stateOf(a, t, hold.id), { state: "released" }, st);
    assert.equal((await confirm(a, t, hold.id)).status, 409, st);
  }
  a.guesty.reservations.delete(hold.reservationId);
  assert.deepEqual(await stateOf(a, t, hold.id), { state: "released" });
  assert.equal(a.guesty.to(RECORD).length, 0);
});

test("the amount to pay is the one this adapter put in the hold's id: an id with another total, or a later end, is nobody's", async () => {
  const a = makeApp();
  const t = await a.connect();
  const hold = await holdOn(a, t);
  const raw = Buffer.from(hold.id, "base64url").toString("latin1");
  const until = String(Date.parse(hold.hold_until) / 1000);
  assert.ok(raw.includes("43912") && raw.includes("USD") && raw.includes(until), "the id carries the total, the currency and the end");
  const again = (text: string) => Buffer.from(text, "latin1").toString("base64url");
  assert.equal(again(raw), hold.id);
  const cheaper = again(raw.replace("43912", "00001"));
  const longer = again(raw.replace(until, String(Number(until) + 86_400)));
  assert.equal((await confirm(a, t, cheaper, { ...PAYMENT, amount: 1 })).status, 404);
  assert.equal((await a.call("GET", `/v1/book/${longer}`, undefined, auth(t))).status, 404);
  assert.equal(a.guesty.to(RECORD).length, 0);
  assert.equal(a.guesty.reservations.get(hold.reservationId), "reserved");
});

test("a booking is read from its own reservation only: another one in Guesty's answer is never taken for it", async () => {
  let answer: unknown = null;
  const guesty = fakeGuesty({ on: (c) => (answer !== null && c.method === "GET" && c.path === "/v1/reservations-v3" ? Response.json(answer) : undefined) });
  const a = makeApp(guesty);
  const t = await a.connect();
  const hold = await holdOn(a, t);
  const request = (await book(a, t, (await quoteOf(a, t)).signature.jws, "host_confirms")).json;
  const other = { _id: "65f0c0deffffffffffffffff", status: "confirmed", confirmationCode: "GY-OTHER" };
  // One reservation comes back and it is not the one asked for: its status and its code say nothing about this
  // booking, which reads as one Guesty does not have.
  for (const shape of [{ reservations: [other] }, { results: [other] }, { data: [other] }, [other], { reservations: [{ reservationId: other._id, status: "confirmed", confirmationCode: "GY-OTHER" }] }]) {
    answer = shape;
    assert.deepEqual(await stateOf(a, t, hold.id), { state: "released" }, JSON.stringify(shape));
    assert.deepEqual(await stateOf(a, t, request.id), { state: "declined" }, JSON.stringify(shape));
    const paid = await confirm(a, t, hold.id);
    assert.equal(paid.status, 409, JSON.stringify(shape));
    assert.ok(!JSON.stringify(paid.json).includes("GY-OTHER"));
  }
  assert.equal(guesty.to(RECORD).length, 0, "no payment was recorded on the strength of another reservation");
  assert.equal(guesty.to("/status").length, 0, "and nothing was confirmed or cancelled");
  assert.deepEqual(a.watched.kinds(), ["made", "made", "token"]);
  // Among several, the one with this id is found.
  answer = { reservations: [other, { _id: hold.reservationId, status: "reserved", confirmationCode: "GY-MINE" }] };
  assert.deepEqual(await stateOf(a, t, hold.id), { state: "held", hold_until: hold.hold_until });
  // A single item that names no id at all is taken for the one asked for: the list was asked for this id alone.
  answer = { reservations: [{ status: "confirmed", confirmationCode: "GY-MINE" }] };
  assert.deepEqual(await stateOf(a, t, hold.id), { state: "confirmed", reservation_id: "GY-MINE" });
  // Two without an id are not.
  answer = { reservations: [{ status: "confirmed" }, { status: "confirmed" }] };
  assert.deepEqual(await stateOf(a, t, hold.id), { state: "released" });
  // An answer that is no list of reservations reads as none.
  for (const odd of [{ reservations: "none" }, { reservations: [null, "x", 7] }, "ok", 7, {}]) {
    answer = odd;
    assert.deepEqual(await stateOf(a, t, hold.id), { state: "released" }, JSON.stringify(odd));
  }
});

// ---------------------------------------------------------------- several instances

test("a quote made on one instance is booked on another, and the hold is read and confirmed on any of the deployment", async () => {
  const guesty = fakeGuesty();
  const deployment = secrets();
  const a = makeApp(guesty, deployment);
  const t = await a.connect();
  const offer = await quoteOf(a, t);
  // The quote is in its offer, not in any instance's memory: Guesty's own quote id comes back out of the offer id.
  const b = makeApp(guesty, deployment, undefined, { store: a.store, now: a.clock });
  const hold = (await book(b, t, offer.signature.jws)).json;
  assert.equal(hold.state, "held");
  assert.equal((guesty.to(RESERVE)[0].body as { quoteId: string }).quoteId, QUOTE_ID);
  // Read by one that shares nothing but the two secrets: the id says which reservation, how much and until when.
  const alone = makeApp(guesty, deployment);
  assert.deepEqual(await stateOf(alone, t, hold.id), { state: "held", hold_until: hold.hold_until });
  // Confirmed by a third, and seen confirmed by the first.
  const c = makeApp(guesty, deployment, undefined, { store: a.store, now: a.clock });
  assert.deepEqual((await confirm(c, t, hold.id)).json, CONFIRMED);
  assert.deepEqual(await stateOf(a, t, hold.id), CONFIRMED);
  // Another deployment opens neither the token nor, with a connection of its own, the booking.
  const stranger = makeApp(guesty, {}, undefined, { store: a.store, now: a.clock });
  assert.equal((await stranger.call("GET", `/v1/book/${hold.id}`, undefined, auth(t))).status, 401);
  assert.equal((await stranger.call("GET", `/v1/book/${hold.id}`, undefined, auth(await stranger.connect()))).status, 404);
});

test("confirm: two instances on one store record the payment once", async () => {
  const guesty = fakeGuesty();
  const deployment = secrets();
  const a = makeApp(guesty, deployment);
  const b = makeApp(guesty, deployment, undefined, { store: a.store, now: a.clock });
  const t = await a.connect();
  const hold = await holdOn(a, t);
  const [x, y] = await Promise.all([confirm(a, t, hold.id), confirm(b, t, hold.id)]);
  const statuses = [x.status, y.status].sort();
  assert.ok(statuses[0] === 200, "one of them confirms");
  assert.ok(statuses[1] === 200 || statuses[1] === 503, "the other confirms too or is told to ask again");
  assert.equal(guesty.to(RECORD).length, 1, "recorded once");
  const retry = await confirm(b, t, hold.id);
  assert.equal(retry.status, 200);
  assert.equal(retry.json.state, "confirmed");
  assert.equal(guesty.to(RECORD).length, 1, "still once");
  assert.deepEqual(guesty.to("/status").map((c) => c.body), [{ status: "confirmed" }]);
});

test("confirm: while one instance records the payment, another is told to ask again, and the hold is not released", async () => {
  const door = gate();
  let armed = false;
  const guesty = fakeGuesty({
    on: async (c) => {
      if (armed && c.path === RECORD) {
        armed = false;
        await door.wait();
      }
      return undefined;
    },
  });
  const deployment = secrets();
  const a = makeApp(guesty, deployment);
  const b = makeApp(guesty, deployment, undefined, { store: a.store, now: a.clock });
  const t = await a.connect();
  const hold = await holdOn(a, t);
  armed = true;
  const first = confirm(a, t, hold.id);
  await door.reached;
  const other = await confirm(b, t, hold.id);
  assert.equal(other.status, 503);
  assert.match(other.json.error.message, /This payment is being confirmed; ask again in a few seconds/);
  assert.equal(other.headers.get("retry-after"), "5");
  const undo = await release(b, t, hold.id);
  assert.equal(undo.status, 400);
  assert.match(undo.json.error.message, /This hold is being confirmed with a payment/);
  door.open();
  assert.deepEqual((await first).json, CONFIRMED);
  assert.deepEqual((await confirm(b, t, hold.id)).json, CONFIRMED);
  assert.equal(guesty.to(RECORD).length, 1);
  assert.equal(guesty.reservations.get(hold.reservationId), "confirmed");
});

test("a payment and a release at the same moment: whichever came first stands", async () => {
  /** Two instances on one store, with one of Guesty's calls held until the test lets it go. */
  const setUp = async (held: (c: { method: string; path: string }) => boolean) => {
    const door = gate();
    const on = { armed: false };
    const guesty = fakeGuesty({
      on: async (c) => {
        if (on.armed && held(c)) {
          on.armed = false;
          await door.wait();
        }
        return undefined;
      },
    });
    const deployment = secrets();
    const a = makeApp(guesty, deployment);
    const b = makeApp(guesty, deployment, undefined, { store: a.store, now: a.clock });
    const t = await a.connect();
    const hold = await holdOn(a, t);
    on.armed = true;
    return { guesty, a, b, t, hold, door };
  };
  // The release came first, and is cancelling in Guesty: the payment waits, then finds the hold gone.
  {
    const { guesty, a, b, t, hold, door } = await setUp((c) => c.method === "PUT");
    const releasing = release(a, t, hold.id);
    await door.reached;
    const pay = await confirm(b, t, hold.id);
    assert.equal(pay.status, 503);
    assert.match(pay.json.error.message, /This hold is being released; ask again in a few seconds/);
    assert.equal(pay.headers.get("retry-after"), "5");
    door.open();
    assert.deepEqual((await releasing).json, { state: "released" });
    assert.equal((await confirm(b, t, hold.id)).status, 409);
    assert.equal(guesty.to(RECORD).length, 0);
    assert.equal(guesty.reservations.get(hold.reservationId), "canceled");
  }
  // The payment came first, and is asking Guesty about the hold: the release is refused.
  {
    const { guesty, a, b, t, hold, door } = await setUp((c) => c.method === "GET" && c.path === "/v1/reservations-v3");
    const paying = confirm(a, t, hold.id);
    await door.reached;
    const undo = await release(b, t, hold.id);
    assert.equal(undo.status, 400);
    assert.match(undo.json.error.message, /This hold is being confirmed with a payment/);
    door.open();
    assert.deepEqual((await paying).json, CONFIRMED);
    assert.equal(guesty.reservations.get(hold.reservationId), "confirmed");
    assert.deepEqual(guesty.to("/status").map((c) => (c.body as { status: string }).status), ["confirmed"]);
    assert.equal((await release(b, t, hold.id)).status, 400);
  }
});

test("two connections whose Guesty accounts give the same reservation id neither see nor block each other's hold", async () => {
  const SAME = "65f0c0de00000000000000aa";
  /** Each account's reservation, by the access token of its connection. */
  const status = new Map<string, string>();
  const guesty = fakeGuesty({
    clients: { [CLIENT_ID]: CLIENT_SECRET, "guesty-client-id-2": "guesty-client-secret-2" },
    on: (c) => {
      const account = c.token ?? "";
      if (c.path === RESERVE) {
        status.set(account, (c.body as { status: string }).status);
        return Response.json({ reservationId: SAME, confirmationCode: `GY-${account}`, status: "reserved" });
      }
      if (c.path === `/v1/reservations-v3/${SAME}/status`) {
        status.set(account, (c.body as { status: string }).status);
        return Response.json({ ok: true });
      }
      if (c.method === "GET" && c.path === "/v1/reservations-v3") return Response.json({ reservations: status.has(account) ? [{ _id: SAME, status: status.get(account), confirmationCode: `GY-${account}` }] : [] });
      return undefined;
    },
  });
  const a = makeApp(guesty);
  const one = await a.connect();
  const two = await a.connect({ client_id: "guesty-client-id-2", client_secret: "guesty-client-secret-2" });
  const h1 = (await book(a, one, (await quoteOf(a, one)).signature.jws)).json;
  const h2 = (await book(a, two, (await quoteOf(a, two)).signature.jws)).json;
  assert.notEqual(h1.id, h2.id, "the same reservation id, two booking ids");
  assert.equal((await a.call("GET", `/v1/book/${h1.id}`, undefined, auth(two))).status, 404);
  assert.equal((await a.call("GET", `/v1/book/${h2.id}`, undefined, auth(one))).status, 404);
  // Paying one says nothing about the other, which is still a hold of its own and can be released.
  assert.deepEqual((await confirm(a, one, h1.id)).json, { state: "confirmed", reservation_id: "GY-tok-1" });
  assert.deepEqual(await stateOf(a, two, h2.id), { state: "held", hold_until: h2.hold_until });
  assert.deepEqual((await release(a, two, h2.id)).json, { state: "released" });
  assert.deepEqual([...status], [["tok-1", "confirmed"], ["tok-2", "canceled"]]);
});

// ---------------------------------------------------------------- only once

test("one quote makes one booking: asked again it answers the same one, and never by the other method", async () => {
  const a = makeApp();
  const t = await a.connect();
  const offer = await quoteOf(a, t);
  const first = await book(a, t, offer.signature.jws);
  assert.deepEqual((await book(a, t, offer.signature.jws)).json, first.json);
  // Other guest details with the same quote change nothing: the booking is made.
  assert.deepEqual((await book(a, t, offer.signature.jws, "bizplug_checkout", { guest: { name: "Someone Else", email: "else@example.com" } })).json, first.json);
  const other = await book(a, t, offer.signature.jws, "host_confirms");
  assert.equal(other.status, 400);
  assert.match(other.json.error.message, /This quote already became a booking by the other method; ask for a new quote/);
  // Half an hour on, long after the quote's ten minutes, it still answers the booking it became.
  a.advance(30 * 60_000);
  assert.deepEqual((await book(a, t, offer.signature.jws)).json, first.json);
  assert.equal(a.guesty.to(RESERVE).length, 1);
  // A day on that note has gone, and so has the quote: nothing more is made with it.
  a.advance(24 * 3600_000);
  const late = await book(a, t, offer.signature.jws);
  assert.equal(late.status, 400);
  assert.match(late.json.error.message, /The quote has expired/);
  assert.equal(a.guesty.to(RESERVE).length, 1);
  assert.deepEqual(await a.watched.live(), []);
});

test("the same quote sent twice at the same moment, on two instances, makes one reservation", async () => {
  const door = gate();
  let armed = false;
  const guesty = fakeGuesty({
    on: async (c) => {
      if (armed && c.path === RESERVE) {
        armed = false;
        await door.wait();
      }
      return undefined;
    },
  });
  const deployment = secrets();
  const a = makeApp(guesty, deployment);
  const b = makeApp(guesty, deployment, undefined, { store: a.store, now: a.clock });
  const t = await a.connect();
  const offer = await quoteOf(a, t);
  armed = true;
  const first = book(a, t, offer.signature.jws);
  await door.reached;
  // Guesty has the first one and has not answered yet.
  for (const app of [b, a]) {
    const r = await book(app, t, offer.signature.jws);
    assert.equal(r.status, 503);
    assert.match(r.json.error.message, /This booking is already being sent to Guesty; try again shortly/);
    assert.equal(r.headers.get("retry-after"), "5");
  }
  door.open();
  const done = (await first).json;
  assert.equal(done.state, "held");
  assert.deepEqual((await book(b, t, offer.signature.jws)).json, done);
  assert.equal(guesty.to(RESERVE).length, 1);
});

test("book: when Guesty refuses, nothing was made and the quote can be sent again; a stay taken meanwhile says so", async () => {
  let answer: (() => Response) | null = null;
  let taken = false;
  const guesty = fakeGuesty({
    days: (date) => ({ date, price: 120, currency: "USD", minNights: 2, status: taken && date === "2027-03-13" ? "booked" : "available" }),
    on: (c) => (answer && c.path === RESERVE ? answer() : undefined),
  });
  const a = makeApp(guesty);
  const t = await a.connect();
  const offer = await quoteOf(a, t);
  answer = () => Response.json({ message: "Guest email is not valid", guest: GUEST }, { status: 400 });
  const refused = await book(a, t, offer.signature.jws);
  assert.equal(refused.status, 503);
  assert.deepEqual(refused.json, { error: { code: "upstream_unavailable", message: "Guesty refused the booking (400)." } });
  // The calendar was asked about the nights of the stay before saying so: still free.
  const looked = new URL(guesty.to("/calendar/").at(-1)!.url).searchParams;
  assert.deepEqual([looked.get("startDate"), looked.get("endDate")], ["2027-03-12", "2027-03-14"]);
  // Somebody else took a night since the quote.
  taken = true;
  const gone = await book(a, t, offer.signature.jws);
  assert.equal(gone.status, 409);
  assert.deepEqual(gone.json, { error: { code: "unavailable", message: "The stay was taken since the quote." } });
  // Neither left a claim on the quote: it works once Guesty takes it.
  assert.deepEqual(a.watched.kinds(), ["token"]);
  taken = false;
  answer = null;
  assert.equal((await book(a, t, offer.signature.jws)).json.state, "held");
  assert.equal(guesty.reservations.size, 1);
});

test("book: a call that was not sent for lack of access, and one Guesty rate-limited, give the quote back", async () => {
  let answer: (() => Response) | null = null;
  const guesty = fakeGuesty({ on: (c) => (answer && c.path === RESERVE ? answer() : undefined) });
  const deployment = secrets();
  const a = makeApp(guesty, deployment);
  const t = await a.connect();
  const offer = await quoteOf(a, t);
  // Guesty refuses the access token, and one minutes old is not replaced: nothing was made.
  answer = () => new Response(JSON.stringify({ message: "Unauthorized" }), { status: 401 });
  const noAccess = await book(a, t, offer.signature.jws);
  assert.equal(noAccess.status, 401);
  assert.match(noAccess.json.error.message, /reconnect the Guesty account/);
  assert.equal(guesty.tokenCount(), 1);
  // Guesty's rate limit: it did nothing with the request.
  answer = () => new Response("{}", { status: 429, headers: { "retry-after": "30" } });
  const limited = await book(a, t, offer.signature.jws);
  assert.equal(limited.status, 503);
  assert.match(limited.json.error.message, /Guesty's rate limit was reached; try again shortly/);
  assert.equal(limited.headers.get("retry-after"), "30");
  // An instance that cannot read Guesty's token from the store sends nothing either.
  answer = null;
  let down = true;
  const flaky = tapped(a.store, (_op, key) => {
    if (down && key.includes(":token:")) throw new Error("store down");
  });
  const b = makeApp(guesty, deployment, undefined, { store: flaky, now: a.clock });
  const { result: blind } = await logged(() => book(b, t, offer.signature.jws));
  assert.equal(blind.status, 503);
  assert.equal(guesty.to(RESERVE).length, 2, "the two tries Guesty refused, and no third");
  assert.deepEqual(a.watched.kinds(), ["token"], "no claim is left on the quote");
  down = false;
  assert.equal((await book(b, t, offer.signature.jws)).json.state, "held");
  assert.equal(guesty.reservations.size, 1);
});

test("book: when it is not known whether Guesty made the reservation, the quote waits two minutes before it is sent again", async () => {
  const cases: [string, () => Response, RegExp][] = [
    ["no answer", () => { throw new Error("socket hang up"); }, /Guesty did not answer in time/],
    ["a 500", () => new Response("<html>Oops</html>", { status: 500 }), /Guesty answered 500/],
    ["an answer that is not JSON", () => new Response("<html>OK</html>", { status: 200 }), /Guesty's answer could not be read/],
    ["an answer without a reservation id", () => Response.json({ status: "reserved" }), /Guesty created no reservation id/],
    ["a reservation id that cannot be passed on", () => Response.json({ reservationId: "65f0 c0de/../x" }), /Guesty's reservation id is not in a form this adapter can pass on/],
  ];
  for (const [name, once, message] of cases) {
    let answer: (() => Response) | null = null;
    const guesty = fakeGuesty({ on: (c) => (answer && c.path === RESERVE ? answer() : undefined) });
    const a = makeApp(guesty);
    const t = await a.connect();
    const offer = await quoteOf(a, t);
    answer = once;
    const r = await book(a, t, offer.signature.jws);
    assert.equal(r.status, 503, name);
    assert.match(r.json.error.message, message, name);
    // Guesty may have the reservation. Sent again at once, the quote makes no second one.
    answer = null;
    const again = await book(a, t, offer.signature.jws);
    assert.equal(again.status, 503, name);
    assert.match(again.json.error.message, /already being sent to Guesty; try again shortly/, name);
    assert.equal(guesty.to(RESERVE).length, 1, name);
    // Two minutes on, with the quote still good, it may be tried again.
    a.advance(2 * 60_000 + 1);
    assert.equal((await book(a, t, offer.signature.jws)).json.state, "held", name);
    assert.equal(guesty.to(RESERVE).length, 2, name);
  }
});

test("book: a reservation that was made is answered even when the store cannot note it, and is never made twice", async () => {
  const guesty = fakeGuesty();
  const deployment = secrets();
  const a = makeApp(guesty, deployment);
  const t = await a.connect();
  let down = false;
  const flaky = tapped(a.store, (op, key) => {
    if (down && op === "set" && key.includes(":made:")) throw new Error(`store down ${GUEST.email}`);
  });
  const b = makeApp(guesty, deployment, undefined, { store: flaky, now: a.clock });
  const offer = await quoteOf(a, t);
  down = true;
  const { result: r, lines } = await logged(() => book(b, t, offer.signature.jws));
  assert.equal(r.status, 200);
  assert.equal(r.json.state, "held");
  assert.deepEqual(lines, ["bizplug-guesty: a reservation was made but could not be recorded"]);
  down = false;
  // The hold works by its id alone.
  assert.deepEqual(await stateOf(a, t, r.json.id), { state: "held", hold_until: r.json.hold_until });
  // The quote's claim stays: asked again, on either instance, it makes nothing.
  for (const app of [a, b]) {
    const again = await book(app, t, offer.signature.jws);
    assert.equal(again.status, 503);
    assert.match(again.json.error.message, /already being sent to Guesty/);
  }
  a.advance(10 * 60_000);
  assert.match((await book(a, t, offer.signature.jws)).json.error.message, /The quote has expired/);
  assert.equal(guesty.to(RESERVE).length, 1);
});

test("book: only a quote this adapter signed, for this connection, for this stay, by a method it offers", async () => {
  let full = false;
  const guesty = fakeGuesty({ days: (date) => ({ date, price: 120, currency: "USD", minNights: 2, status: full ? "booked" : "available" }) });
  const a = makeApp(guesty);
  const t = await a.connect({ booking_url: "https://book.azul.example/stay" });
  const jws = (await quoteOf(a, t)).signature.jws;
  const refused = async (body: Record<string, unknown>, message: RegExp, token = t) => {
    const r = await a.call("POST", "/v1/book", { method: "host_confirms", offer: jws, ...STAY, guest: GUEST, ...body }, auth(token));
    assert.equal(r.status, 400, String(message));
    assert.match(r.json.error.message, message);
    assert.deepEqual(Object.keys(r.json), ["error"]);
  };
  await refused({ method: "pay_later" }, /method must be one of partner_link, bizplug_checkout, host_confirms/);
  await refused({ method: undefined }, /method must be one of/);
  await refused({ check_in: "2027-03-11" }, /The stay is not the one quoted/);
  await refused({ check_out: "2027-03-16" }, /The stay is not the one quoted/);
  await refused({ adults: 1 }, /The stay is not the one quoted/);
  await refused({ children: 0 }, /The stay is not the one quoted/);
  await refused({ unit: "66afac773445df0013074d3d" }, /The stay is not the one quoted/);
  await refused({ check_in: "12 March" }, /check_in must be YYYY-MM-DD/);
  await refused({ check_out: "2027-03-12" }, /check_out must be after check_in/);
  await refused({ adults: 0 }, /adults must be a whole number from 1 to 50/);
  await refused({ children: 1.5 }, /children must be a whole number from 0 to 50/);
  await refused({ offer: undefined }, /offer is not a quote this adapter signed/);
  await refused({ offer: "a.b.c" }, /offer is not a quote this adapter signed/);
  await refused({ offer: { jws } }, /offer is not a quote this adapter signed/);
  // The price changed, the signature kept.
  const [h, , s] = jws.split(".");
  const cheaper = Buffer.from(JSON.stringify({ ...payloadOf(jws), price: { ...payloadOf(jws).price, agent_total: 1 } })).toString("base64url");
  await refused({ offer: `${h}.${cheaper}.${s}` }, /offer is not a quote this adapter signed/);
  // Another connection's quote, though it is the same Guesty account on the same adapter.
  await refused({}, /offer is not a quote for this connection/, await a.connect());
  // A signed "unavailable" is not a quote: it books nothing.
  full = true;
  const none = await a.call("POST", "/v1/quote", STAY, auth(t));
  assert.equal(none.json.state, "unavailable");
  await refused({ offer: none.json.offer.signature.jws }, /offer is not a quote this adapter signed/);
  full = false;
  // Another deployment's quote, for the very same stay.
  const b = makeApp();
  await refused({ offer: (await quoteOf(b, await b.connect())).signature.jws }, /offer is not a quote this adapter signed/);
  // After its ten minutes.
  a.advance(10 * 60_000);
  await refused({}, /The quote has expired; ask for a new one/);
  await refused({ method: "bizplug_checkout" }, /The quote has expired; ask for a new one/);
  await refused({ method: "partner_link" }, /The quote has expired; ask for a new one/);
  assert.equal(guesty.to("/reservations-v3").length, 0, "none of them reached Guesty's reservations");
  assert.deepEqual(a.watched.kinds(), ["token"]);
});

// ---------------------------------------------------------------- when a step fails

test("confirm: a payment record that failed is made when BizPlug asks again, and the hold is not released meanwhile", async () => {
  let failing = true;
  const guesty = fakeGuesty({ on: (c) => (failing && c.path === RECORD ? new Response("{}", { status: 500 }) : undefined) });
  const a = makeApp(guesty);
  const t = await a.connect();
  const hold = await holdOn(a, t);
  const first = await confirm(a, t, hold.id);
  assert.equal(first.status, 503);
  assert.equal(guesty.reservations.get(hold.reservationId), "confirmed", "Guesty has the reservation confirmed");
  // The hold belongs to that payment now: it is not released, and no other payment takes it.
  const undo = await release(a, t, hold.id);
  assert.equal(undo.status, 400);
  assert.match(undo.json.error.message, /This hold is being confirmed with a payment/);
  assert.match((await confirm(a, t, hold.id, { ...PAYMENT, reference: "pi_another" })).json.error.message, /confirmed with another payment/);
  assert.equal(guesty.reservations.get(hold.reservationId), "confirmed");
  failing = false;
  assert.deepEqual((await confirm(a, t, hold.id)).json, CONFIRMED);
  assert.equal(guesty.to(RECORD).length, 2, "the try that failed and the one Guesty took");
  assert.equal(guesty.to("/status").length, 1, "confirmed in Guesty once");
  assert.deepEqual((await confirm(a, t, hold.id)).json, CONFIRMED);
  assert.equal(guesty.to(RECORD).length, 2);
});

test("confirm: a hold Guesty let go cannot be paid, and a payment that was never recorded stops holding it", async () => {
  let failing = true;
  const guesty = fakeGuesty({ on: (c) => (failing && c.path === RECORD ? new Response("{}", { status: 500 }) : undefined) });
  const a = makeApp(guesty);
  const t = await a.connect();
  const hold = await holdOn(a, t);
  assert.equal((await confirm(a, t, hold.id)).status, 503);
  assert.deepEqual(a.watched.kinds(), ["made", "paid", "token"]);
  // The host cancels the reservation in Guesty before the payment is ever recorded.
  guesty.reservations.set(hold.reservationId, "canceled");
  failing = false;
  const late = await confirm(a, t, hold.id);
  assert.equal(late.status, 409);
  assert.equal(late.json.error.code, "unavailable");
  assert.deepEqual(a.watched.kinds(), ["made", "token"], "the payment's mark went with it");
  assert.deepEqual((await release(a, t, hold.id)).json, { state: "released" });
  assert.equal(guesty.to(RECORD).length, 1);
});

test("confirm: when the store cannot note a recorded payment, the answer is still confirmed and nobody records it again right away", async () => {
  const guesty = fakeGuesty();
  const deployment = secrets();
  const a = makeApp(guesty, deployment);
  const t = await a.connect();
  const hold = await holdOn(a, t);
  // The store takes the note that a payment is being recorded, and fails from the moment Guesty has the record.
  const flaky = tapped(a.store, (op, key) => {
    if (op === "set" && key.includes(":paid:") && guesty.to(RECORD).length) throw new Error("store down");
  });
  const b = makeApp(guesty, deployment, undefined, { store: flaky, now: a.clock });
  const { result: r, lines } = await logged(() => confirm(b, t, hold.id));
  assert.deepEqual(r.json, CONFIRMED);
  assert.deepEqual(lines, ["bizplug-guesty: a payment was recorded in Guesty but that could not be written to the store"]);
  // The claim on the hold is left to end by itself, so for two minutes nobody records the payment again.
  for (const app of [a, b]) {
    const again = await confirm(app, t, hold.id);
    assert.equal(again.status, 503);
    assert.match(again.json.error.message, /This payment is being confirmed; ask again in a few seconds/);
  }
  assert.equal(guesty.to(RECORD).length, 1);
  assert.equal((await release(a, t, hold.id)).status, 400, "and the hold is not released");
  assert.deepEqual(await stateOf(a, t, hold.id), CONFIRMED);
});

test("an answer comes before BizPlug stops waiting; a booking Guesty was slow with is found when BizPlug asks again", async () => {
  const doors = { [RESERVE]: gate(), "/calendar/": gate() };
  let slow = "";
  const guesty = fakeGuesty({
    on: async (c) => {
      const at = slow && c.path.includes(slow) ? (slow as keyof typeof doors) : null;
      if (at) {
        slow = "";
        await doors[at].wait();
      }
      return undefined;
    },
  });
  const a = makeApp(guesty, {}, { read: 40, write: 40 });
  const t = await a.connect();
  const offer = await quoteOf(a, t);
  slow = "/calendar/";
  const read = await a.call("GET", `/v1/calendar?unit=${UNIT}&from=2027-03-01&to=2027-03-02`, undefined, auth(t));
  assert.equal(read.status, 503);
  assert.match(read.json.error.message, /The adapter could not answer in time; try again/);
  assert.equal(read.headers.get("retry-after"), "5");
  doors["/calendar/"].open();
  slow = RESERVE;
  const r = await book(a, t, offer.signature.jws);
  assert.equal(r.status, 503);
  assert.match(r.json.error.message, /The adapter could not answer in time; try again/);
  // Asked again while Guesty is still at it: nothing is sent twice.
  assert.match((await book(a, t, offer.signature.jws)).json.error.message, /already being sent to Guesty/);
  doors[RESERVE].open();
  await new Promise((done) => setTimeout(done, 20));
  // The work went on after the answer: the reservation is there, and the same quote answers it.
  const found = await book(a, t, offer.signature.jws);
  assert.equal(found.json.state, "held");
  assert.equal(guesty.to(RESERVE).length, 1);
});

test("a booking's state is not guessed: when Guesty cannot be asked, the answer is 503", async () => {
  let answer: (() => Response) | null = null;
  const guesty = fakeGuesty({ on: (c) => (answer && c.method === "GET" && c.path === "/v1/reservations-v3" ? answer() : undefined) });
  const a = makeApp(guesty);
  const t = await a.connect();
  const hold = await holdOn(a, t);
  answer = () => new Response("<html>Bad gateway</html>", { status: 502 });
  for (const r of [await a.call("GET", `/v1/book/${hold.id}`, undefined, auth(t)), await confirm(a, t, hold.id), await release(a, t, hold.id)]) {
    assert.equal(r.status, 503);
    assert.equal(r.json.error.message, "Guesty answered 502.");
  }
  answer = () => Response.json({ message: "Forbidden for this account", guest: GUEST }, { status: 403 });
  const forbidden = await a.call("GET", `/v1/book/${hold.id}`, undefined, auth(t));
  assert.equal(forbidden.status, 503);
  assert.equal(forbidden.json.error.message, "Guesty refused the request (403).");
  // Nothing was changed or left behind by the tries: the hold is confirmed as if they had not happened.
  assert.deepEqual(a.watched.kinds(), ["made", "token"]);
  answer = null;
  assert.deepEqual((await confirm(a, t, hold.id)).json, CONFIRMED);
  assert.equal(guesty.to(RECORD).length, 1);
});
