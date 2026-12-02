// Cases found by review: each one was a defect once.
import { test } from "node:test";
import assert from "node:assert/strict";
import { createServer, request } from "node:http";
import { connect as tcp } from "node:net";
import type { AddressInfo } from "node:net";
import { listener, storeFor } from "../src/server.ts";
import { MemoryStore } from "../src/store.ts";
import { auth, connectState, day, fakeHospitable, fixture, makeApp, OAUTH_ENV, RETURN, UNIT } from "./helpers.ts";

const STAY = { unit: UNIT, check_in: "2027-03-12", check_out: "2027-03-15", adults: 2, children: 1 };
const quoteOf = () => structuredClone(fixture("quote.json"));

test("server: a request node cannot read, an aborted upload and a body over 1 MB do not stop the server", async () => {
  const a = makeApp();
  const server = createServer(listener(a.handle)).listen(0, "127.0.0.1");
  await new Promise((r) => server.once("listening", r));
  const port = (server.address() as AddressInfo).port;
  const raw = (text: string, wait = 150) =>
    new Promise<string>((done) => {
      let out = "";
      const s = tcp(port, "127.0.0.1", () => s.write(text));
      s.on("data", (d) => (out += d));
      s.on("close", () => done(out));
      s.on("error", () => done(out));
      setTimeout(() => s.destroy(), wait);
    });
  const get = (path: string) =>
    new Promise<number>((done, fail) => request({ port, host: "127.0.0.1", path }, (res) => (res.resume(), done(res.statusCode!))).on("error", fail).end());
  try {
    assert.match(await raw("TRACE / HTTP/1.1\r\nHost: x\r\n\r\n"), /^HTTP\/1\.1 405 /);
    assert.match(await raw("PUT /v1/quote HTTP/1.1\r\nHost: x\r\nContent-Length: 0\r\n\r\n"), /^HTTP\/1\.1 405 /);
    // A body announced and never sent: the client hangs up mid-upload.
    await raw("POST /v1/quote HTTP/1.1\r\nHost: x\r\nContent-Length: 1000\r\n\r\n12345678", 50);
    assert.match(await raw(`POST /v1/quote HTTP/1.1\r\nHost: x\r\nContent-Length: ${2 * 1024 * 1024}\r\n\r\n${"x".repeat(1024 * 1024 + 10)}`, 400), /^HTTP\/1\.1 413 /);
    assert.equal(await get("/.well-known/jwks.json"), 200, "still serving");
    assert.equal(await get("/v1/units"), 401);
  } finally {
    server.close();
  }
});

test("server: only an adapter on localhost keeps its connections in memory", () => {
  assert.throws(() => storeFor({}, false), /MONGODB_URI is required/);
  const warn = console.warn;
  console.warn = () => undefined;
  try {
    assert.ok(storeFor({}, true) instanceof MemoryStore);
  } finally {
    console.warn = warn;
  }
});

test("quote: the day of arrival is always read, also when it is yesterday in UTC", async () => {
  const a = makeApp();
  const t = await a.connect();
  // NOW is 2027-03-01T12:00Z: a guest in Honolulu arriving "today", 28 February there.
  const r = await a.call("POST", "/v1/quote", { ...STAY, check_in: "2027-02-28", check_out: "2027-03-03" }, auth(t));
  assert.equal(r.json.state, "quoteable");
  assert.match(a.hospitable.to("/calendar").at(-1)!.url, /start_date=2027-02-28&/);
});

test("quote: a long stay is read in calls of at most 62 days, and a day Hospitable did not answer for is unknown, not taken", async () => {
  const a = makeApp();
  const t = await a.connect();
  const long = await a.call("POST", "/v1/quote", { ...STAY, check_in: "2027-04-01", check_out: "2027-07-10" }, auth(t));
  assert.equal(long.json.state, "quoteable");
  const spans = a.hospitable.to("/calendar").map((c) => new URL(c.url).searchParams);
  assert.deepEqual(spans.map((q) => `${q.get("start_date")}..${q.get("end_date")}`), ["2027-04-01..2027-06-01", "2027-06-02..2027-07-10"]);
  for (const q of spans) assert.ok((Date.parse(q.get("end_date")!) - Date.parse(q.get("start_date")!)) / 86400000 + 1 <= 62);
  const year = await a.call("POST", "/v1/quote", { ...STAY, check_in: "2027-04-01", check_out: "2028-03-31" }, auth(t));
  assert.equal(year.json.state, "quoteable");
  assert.equal(a.hospitable.to("/calendar").length, 2 + 6, "365 nights: six calls at once");

  for (const gone of ["2027-03-12", "2027-03-14", "2027-03-15"]) {
    const h = fakeHospitable({ days: (d) => (d === gone ? null : day(d)) });
    const b = makeApp(h);
    const r = await b.call("POST", "/v1/quote", STAY, auth(await b.connect()));
    assert.deepEqual(r.json, { state: "unknown", reason: "Hospitable's calendar did not cover every day of this stay." }, gone);
    assert.equal(h.to("/quote").length, 0);
  }
  // Hospitable shortened the answer: the same.
  const short = makeApp(fakeHospitable({ days: (d) => (d > "2027-03-13" ? null : day(d)) }));
  assert.equal((await short.call("POST", "/v1/quote", STAY, auth(await short.connect()))).json.state, "unknown");
  // Too many guests needs no calendar.
  const many = makeApp(fakeHospitable({ days: () => null }));
  assert.equal((await many.call("POST", "/v1/quote", { ...STAY, adults: 5 }, auth(await many.connect()))).json.offer.offer.availability.reason, "too_many_guests");
});

test("quote: a date that does not exist is refused, on the calendar too", async () => {
  const a = makeApp();
  const t = await a.connect();
  for (const stay of [{ check_in: "2027-04-31", check_out: "2027-05-03" }, { check_in: "2027-04-28", check_out: "2027-04-31" }, { check_in: "2027-02-29", check_out: "2027-03-02" }]) {
    const r = await a.call("POST", "/v1/quote", { ...STAY, ...stay }, auth(t));
    assert.equal(r.status, 400, JSON.stringify(stay));
    assert.match(r.json.error.message, /must be YYYY-MM-DD/);
  }
  const cal = await a.call("GET", `/v1/calendar?unit=${UNIT}&from=2027-02-30&to=2027-03-04`, undefined, auth(t));
  assert.equal(cal.status, 400);
  assert.match(cal.json.error.message, /from and to must be/);
  assert.equal((await a.call("GET", `/v1/calendar?unit=${UNIT}&from=2028-02-29&to=2028-03-01`, undefined, auth(t))).status, 200, "a leap day is a day");
});

test("quote: a total that is zero, stands alone or disagrees with its parts is unknown; fee lines that do not add up are one line", async () => {
  const state = async (edit: (q: ReturnType<typeof quoteOf>) => void) => {
    const q = quoteOf();
    edit(q);
    const a = makeApp(fakeHospitable({ quote: q }));
    const r = await a.call("POST", "/v1/quote", STAY, auth(await a.connect()));
    return r.json.state === "quoteable" ? r.json.offer.offer.price : `${r.json.state}: ${r.json.reason}`;
  };
  const t = (q: ReturnType<typeof quoteOf>) => q.data.financials.totals;
  assert.match(await state((q) => ((t(q).total[0].amount = 0), (t(q).sub_total[0].amount = -7992))), /unknown: .*no total/);
  assert.match(await state((q) => (delete t(q).sub_total, delete t(q).total_fees, (t(q).total[0].amount = 1))), /unknown: .*totals not in the documented form/);
  assert.match(await state((q) => delete t(q).total_fees), /unknown: .*totals not in the documented form/);
  assert.match(await state((q) => (q.data.financials.fees[0].amount = -5000)), /unknown: .*without a usable amount/, "a negative fee is not documented");
  assert.match(await state((q) => (q.data.financials.taxes[0].amount = -3992)), /unknown: .*without a usable amount/);
  assert.match(await state((q) => (q.data.financials.taxes = "none")), /unknown: .*without a usable amount/);
  assert.match(await state((q) => (t(q).total[0].amount = Number.MAX_SAFE_INTEGER + 2)), /unknown: .*no total/);
  // Fee lines beyond `total_fees` (the reference does not say which fees are in sub_total): the total holds, one line is shown.
  const price = await state((q) => q.data.financials.fees.push({ amount: 99999, formatted: "", label: "Resort fee", category: "Guest fees" }));
  assert.equal(price.agent_total, 42912);
  assert.deepEqual(price.adjustments, [{ label: "Fees", amount: 5000 }, { label: "Promo code (1234)", amount: -1000 }, { label: "Lodging taxes", amount: 3992 }]);
  assert.equal(price.public_total, undefined, "Hospitable names no public price");
  const none = await state((q) => ((q.data.financials.fees = []), (q.data.financials.discounts = []), (q.data.financials.taxes = []), (t(q).total_fees[0].amount = 0), (t(q).total[0].amount = 34920)));
  assert.deepEqual(none.adjustments, []);
  assert.equal(none.agent_total, 34920);
});

test("quote: no price is signed in a currency runtimes count differently", async () => {
  for (const currency of ["HUF", "IDR", "IQD"]) {
    const q = quoteOf();
    q.data.currency = currency;
    const a = makeApp(fakeHospitable({ quote: q, days: (d) => day(d, { price: { amount: 100, formatted: "", currency } }) }));
    const r = await a.call("POST", "/v1/quote", STAY, auth(await a.connect()));
    assert.deepEqual(r.json, { state: "unknown", reason: `Hospitable's quote could not be read: ${currency} amounts cannot be passed on safely.` });
  }
});

test("rules: 'pets not allowed' is said; 'pets allowed' is not, because the quote is asked without pets", async () => {
  const p = structuredClone(fixture("properties.json").data[0]);
  p.house_rules.pets_allowed = false;
  const a = makeApp(fakeHospitable({ properties: [p] }));
  const r = await a.call("POST", "/v1/quote", STAY, auth(await a.connect()));
  assert.deepEqual(r.json.offer.offer.rules, { check_in_time: "15:00", check_out_time: "11:00", pets: "not allowed" });
});

test("units: text keeps what is not a tag; property ids match whatever their case; the status label follows the account", async () => {
  const one = fixture("properties.json").data[0];
  const props = [{ ...one, id: one.id.toUpperCase(), public_name: "Loft <3 beds> by the sea & <b>pool</b>", summary: "Sleeps 2 < 4 and 5 > 3" }];
  let listed = true;
  const h = fakeHospitable({ on: (c) => (!listed && c.url.includes("/v2/properties?") ? new Response(JSON.stringify({ data: [{ ...props[0], listed: false }], meta: { last_page: 1 } }), { status: 200 }) : undefined), properties: props });
  const a = makeApp(h);
  const r = await a.call("POST", "/v1/connect", { fields: { access_token: "pat-good", property_ids: one.id } });
  assert.equal(r.status, 200, "the id was typed in lower case, Hospitable has it in upper case");
  const chosen = (await a.call("GET", "/v1/units", undefined, auth(r.json.connection_token))).json.units[0];
  assert.equal(chosen.name, "Loft <3 beds> by the sea & pool");
  assert.equal(chosen.description, "Sleeps 2 < 4 and 5 > 3");
  const t = await a.connect();
  assert.equal((await a.call("GET", "/v1/status", undefined, auth(t))).json.label, "Hospitable: 1 property");
  listed = false;
  assert.deepEqual((await a.call("GET", "/v1/status", undefined, auth(t))).json, { ok: true, label: "Hospitable: 0 properties", units: 0, billing: { state: "free" } });
});

test("connect: a chosen property without a guest capacity is named, not dropped in silence", async () => {
  const a = makeApp();
  const r = await a.call("POST", "/v1/connect", { fields: { access_token: "pat-good", property_ids: `${UNIT},c3d4e5f6-0a1b-4c2d-8e3f-4a5b6c7d8e9f` } });
  assert.equal(r.status, 400);
  assert.match(r.json.error.message, /no guest capacity.*c3d4e5f6/);
});

test("after connecting: Hospitable's 403 asks the business to look at its access, a 404 is a property that is gone", async () => {
  let status = 0;
  const h = fakeHospitable({ on: (c) => (status && c.url.includes("/calendar") ? new Response(JSON.stringify({ status_code: String(status), reason_phrase: "x" }), { status }) : undefined) });
  const a = makeApp(h);
  const t = await a.connect();
  const cal = () => a.call("GET", `/v1/calendar?unit=${UNIT}&from=2027-03-01&to=2027-03-02`, undefined, auth(t));
  status = 403;
  assert.equal((await cal()).json.error.code, "unauthorized");
  assert.equal((await a.call("POST", "/v1/quote", STAY, auth(t))).status, 401);
  status = 404;
  assert.equal((await cal()).json.error.code, "not_found");
  status = 422;
  assert.equal((await cal()).json.error.code, "upstream_unavailable");
});

test("redirect connection: one attempt per state; a cookie per attempt, for this adapter's path only", async () => {
  const a = makeApp(fakeHospitable(), { ...OAUTH_ENV, ADAPTER_BASE_URL: "https://stay.example/hospitable" });
  const state = connectState();
  const path = `/hospitable/connect?state=${encodeURIComponent(state)}&return_url=${encodeURIComponent(RETURN)}`;
  const first = await a.handle(new Request(`http://localhost${path}`));
  assert.equal(first.status, 302);
  const id = new URL(first.headers.get("location")!).searchParams.get("state")!;
  const cookie = first.headers.get("set-cookie")!;
  assert.match(cookie, new RegExp(`^bizplug_connect_${id}=[A-Za-z0-9_-]{32}; Max-Age=900; Path=/hospitable; HttpOnly; Secure; SameSite=Lax$`));
  assert.equal((await a.handle(new Request(`http://localhost${path}`))).status, 400, "the same state opens nothing twice");
  // A second connection started in another tab does not undo the first.
  const other = await a.handle(new Request(`http://localhost/hospitable/connect?state=${encodeURIComponent(connectState())}&return_url=${encodeURIComponent(RETURN)}`));
  const both = `${cookie.split(";")[0]}; ${other.headers.get("set-cookie")!.split(";")[0]}`;
  const back = await a.handle(new Request(`http://localhost/hospitable/oauth/callback?code=hosp-code&state=${id}`, { headers: { cookie: both } }));
  assert.equal(back.status, 302);
  assert.match(back.headers.get("set-cookie")!, new RegExp(`^bizplug_connect_${id}=; Max-Age=0; Path=/hospitable;`));
  assert.ok(back.headers.get("location")!.startsWith(`${RETURN}?state=`));
  // The first attempt's cookie does not open the second attempt.
  const otherId = new URL(other.headers.get("location")!).searchParams.get("state")!;
  assert.equal((await a.handle(new Request(`http://localhost/hospitable/oauth/callback?code=hosp-code&state=${otherId}`, { headers: { cookie: cookie.split(";")[0] } }))).status, 400);
});

test("access token: vendor credentials Hospitable refuses are this adapter's failure (503), not a reason to reconnect", async () => {
  let broken = false;
  const h = fakeHospitable({ on: (c) => (broken && c.url.includes("/oauth/token") ? new Response(JSON.stringify({ error: "invalid_client" }), { status: 401 }) : undefined) });
  const a = makeApp(h, OAUTH_ENV);
  const { token } = await a.connectOAuth();
  a.advance(12 * 3600_000);
  broken = true;
  const r = await a.call("GET", `/v1/calendar?unit=${UNIT}&from=2027-03-01&to=2027-03-02`, undefined, auth(token));
  assert.equal(r.status, 503);
  assert.equal(r.json.error.code, "upstream_unavailable");
});

test("access token: two instances renewing at once with a refresh token that works once both go on", async () => {
  // A second copy of the client module is a second server process: it has its own table of renewals under way.
  const twin = (await import(new URL("../src/hospitable.ts?instance=2", import.meta.url).href)) as typeof import("../src/hospitable.ts");
  const one = await import("../src/hospitable.ts");
  const h = fakeHospitable({ singleUseRefresh: true });
  const a = makeApp(h, OAUTH_ENV);
  const { token } = await a.connectOAuth();
  const { createHash } = await import("node:crypto");
  const conn = (await a.store.connectionByTokenHash(createHash("sha256").update(token).digest("hex")))!;
  a.advance(12 * 3600_000);
  const deps = { cfg: a.cfg, store: a.store, fetch: h.fetch as never, now: a.clock };
  const [x, y] = await Promise.all([new one.HospitableClient(deps, structuredClone(conn)).token(), new twin.HospitableClient(deps, structuredClone(conn)).token()]);
  assert.equal(h.tokenCalls(), 3, "the code exchange, and both instances asked to renew");
  assert.equal(x, "acc-3");
  assert.equal(y, "acc-3", "the instance that was refused uses what the other one saved");
});

test("access token: a renewal is not lost when the store fails once", async () => {
  const h = fakeHospitable();
  const a = makeApp(h, OAUTH_ENV);
  const { token } = await a.connectOAuth();
  a.advance(12 * 3600_000);
  const update = a.store.updateConnection.bind(a.store);
  let failures = 1;
  a.store.updateConnection = async (id, patch) => {
    if ("auth" in patch && failures-- > 0) throw new Error("store down");
    return update(id, patch);
  };
  const cal = () => a.call("GET", `/v1/calendar?unit=${UNIT}&from=2027-03-01&to=2027-03-02`, undefined, auth(token));
  assert.equal((await cal()).status, 200);
  a.advance(12 * 3600_000);
  assert.equal((await cal()).status, 200);
  assert.equal((h.to("/oauth/token").at(-1)!.body as { refresh_token: string }).refresh_token, "ref-3", "the refresh token of the first renewal was kept");
});
