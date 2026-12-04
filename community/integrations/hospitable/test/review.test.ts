// Cases found by review. Most were a defect once. Where the defect was in how connections and tokens were stored, the
// test now says what holds with the store the adapter has; the cases with several instances on one store came with it.
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { createServer, request } from "node:http";
import { connect as tcp } from "node:net";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { listener, run, type Kv } from "../../kit/src/index.ts";
import { hospitable } from "../src/app.ts";
import { auth, BASE, bizplugSignature, connectState, day, fakeHospitable, fixture, makeApp, NOW, OAUTH_ENV, PAT, RETURN, secrets, UNIT, watchedStore } from "./helpers.ts";

const STAY = { unit: UNIT, check_in: "2027-03-12", check_out: "2027-03-15", adults: 2, children: 1 };
const CAL = `/v1/calendar?unit=${UNIT}&from=2027-03-01&to=2027-03-02`;
const quoteOf = () => structuredClone(fixture("quote.json"));
/** One deployment's own clock and store, for tests that make the store misbehave or run several instances on it. */
function shared() {
  let now = NOW;
  const clock = () => now;
  return { clock, advance: (ms: number) => (now += ms), watched: watchedStore(clock) };
}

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
    server.closeAllConnections();
    await new Promise((r) => server.close(r));
  }
});

test("server: started with nothing but its keys it serves access-token connections; sign-ins off localhost need a store that lasts", async () => {
  const env = { ADAPTER_BASE_URL: BASE, HOST: "127.0.0.1", ...secrets() };
  const quiet = { argv: [], port: 0, quiet: true, fetch: fakeHospitable().fetch as never };
  // No STORE_URL, no database: the adapter starts and answers. A connection is in its token, so memory is enough.
  const plain = await run([hospitable], { env, ...quiet });
  try {
    assert.equal(plain.store.durable, false);
    assert.equal((await fetch(`http://127.0.0.1:${plain.port}/.well-known/jwks.json`)).status, 200);
  } finally {
    await plain.close();
  }
  // With vendor credentials businesses sign in, and Hospitable's renewed tokens must outlive a restart: memory is refused.
  await assert.rejects(run([hospitable], { env: { ...env, ...OAUTH_ENV }, ...quiet }), { message: /^HOSPITABLE_CLIENT_ID is set, .*STORE_URL=file:\.\/data\/adapters\.db/ });
  // One file is enough for one machine.
  const dir = mkdtempSync(join(tmpdir(), "bizplug-hospitable-"));
  try {
    const kept = await run([hospitable], { env: { ...env, ...OAUTH_ENV, STORE_URL: `file:${join(dir, "adapters.db")}` }, ...quiet });
    try {
      assert.equal(kept.store.durable, true);
      assert.deepEqual(kept.apps[0].notes, ["businesses connect by signing in to Hospitable (HOSPITABLE_CLIENT_ID is set)"]);
    } finally {
      await kept.close();
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("server: a sign-in outlives a restart on a file store, and the file holds no token as text", async () => {
  const h = fakeHospitable();
  const dir = mkdtempSync(join(tmpdir(), "bizplug-hospitable-"));
  const env = { ADAPTER_BASE_URL: BASE, HOST: "127.0.0.1", ...secrets(), ...OAUTH_ENV, STORE_URL: `file:${join(dir, "adapters.db")}` };
  const start = () => run([hospitable], { env, argv: [], port: 0, quiet: true, fetch: h.fetch as never });
  // Over HTTP and on the real clock, as BizPlug and a business's browser would call it.
  const signed = (port: number, method: string, path: string, token = "", body?: unknown) => {
    const text = body === undefined ? "" : JSON.stringify(body);
    const headers = { "bizplug-signature": bizplugSignature(method, path, text, {}, Date.now()), ...(token ? auth(token) : {}) };
    return fetch(`http://127.0.0.1:${port}${path}`, { method, headers, ...(text ? { body: text } : {}) });
  };
  try {
    let token = "";
    const first = await start();
    try {
      const at = `http://127.0.0.1:${first.port}`;
      const state = connectState({}, { at: Date.now() });
      const begin = await fetch(`${at}/connect?state=${encodeURIComponent(state)}&return_url=${encodeURIComponent(RETURN)}`, { redirect: "manual" });
      assert.equal(begin.status, 302);
      const attempt = new URL(begin.headers.get("location")!).searchParams.get("state")!;
      const back = await fetch(`${at}/oauth/callback?code=hosp-code&state=${attempt}`, { redirect: "manual", headers: { cookie: begin.headers.get("set-cookie")!.split(";")[0] } });
      assert.equal(back.status, 302);
      const code = new URL(back.headers.get("location")!).searchParams.get("code")!;
      const exchanged = await signed(first.port, "POST", "/v1/connect/token", "", { code, state });
      assert.equal(exchanged.status, 200);
      token = (await exchanged.json()).connection_token;
      assert.equal((await signed(first.port, "GET", CAL, token)).status, 200);
    } finally {
      await first.close();
    }
    // The process is gone. Another one on the same file and the same two secrets goes on with the connection.
    const second = await start();
    try {
      assert.equal((await signed(second.port, "GET", CAL, token)).status, 200);
      assert.equal(h.tokenCalls(), 1, "with the tokens the first one kept: Hospitable's sign-in service was not asked again");
      assert.equal(h.to("/calendar").at(-1)!.auth, "Bearer acc-2");
    } finally {
      await second.close();
    }
    const onDisk = Buffer.concat(readdirSync(dir).map((f) => readFileSync(join(dir, f)))).toString("latin1");
    assert.ok(onDisk.includes("hospitable:oauth:"), "the tokens' entry is in the file");
    for (const text of ["acc-2", "ref-2", "vendor-secret", token]) assert.ok(!onDisk.includes(text), `${text.slice(0, 13)} is not in the file`);
  } finally {
    rmSync(dir, { recursive: true, force: true });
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
  // Among instances on one store one renews at a time (oauth.test.ts). Here the claim to renew does not hold, as when
  // a renewal outlasts its claim: both ask Hospitable with the same refresh token, and Hospitable takes it once.
  const h = fakeHospitable({ singleUseRefresh: true });
  const { clock, advance, watched } = shared();
  const loose: Kv = { ...watched.store, add: (k, v, ttl) => (k.includes(":renewing:") ? Promise.resolve(true) : watched.store.add(k, v, ttl)) };
  const deployment = { ...secrets(), ...OAUTH_ENV };
  const a = makeApp(h, deployment, undefined, { store: loose, now: clock });
  const b = makeApp(h, deployment, undefined, { store: loose, now: clock });
  const { token } = await a.connectOAuth();
  advance(12 * 3600_000);
  const [x, y] = await Promise.all([a.call("GET", CAL, undefined, auth(token)), b.call("GET", CAL, undefined, auth(token))]);
  assert.equal(h.tokenCalls(), 3, "the code exchange, and both instances asked to renew");
  assert.deepEqual([x.status, y.status], [200, 200]);
  assert.deepEqual(h.to("/calendar").slice(-2).map((c) => c.auth), ["Bearer acc-3", "Bearer acc-3"], "the instance that was refused uses what the other one saved");
});

test("access token: while another instance holds the claim to renew and saves nothing, a call answers 503 and spends nothing", async () => {
  const h = fakeHospitable({ singleUseRefresh: true });
  const { clock, advance, watched } = shared();
  // The wait for the other instance is real time in the adapter; here it passes at once.
  const a = makeApp(h, OAUTH_ENV, undefined, { store: watched.store, now: clock, sleep: async () => undefined });
  const { token } = await a.connectOAuth();
  const id = a.kit.tokens.open(token)!.id;
  advance(12 * 3600_000);
  // An instance took the claim and stopped before it saved anything.
  assert.equal(await watched.store.add(`hospitable:renewing:${id}`, "1", 15_000), true);
  const r = await a.call("GET", CAL, undefined, auth(token));
  assert.equal(r.status, 503);
  assert.equal(r.json.error.code, "upstream_unavailable");
  assert.match(r.json.error.message, /being renewed; try again shortly/);
  assert.equal(r.headers.get("retry-after"), "5");
  assert.equal(h.tokenCalls(), 1, "the refresh token was not used by a second instance");
  // The claim ends by itself: the next call renews.
  advance(15_000);
  assert.equal((await a.call("GET", CAL, undefined, auth(token))).status, 200);
  assert.equal(h.tokenCalls(), 2);
  assert.equal(h.to("/calendar").at(-1)!.auth, "Bearer acc-3");
});

test("access token: a business that disconnects while its tokens are renewed stays forgotten, whichever comes last", async () => {
  const deployment = { ...secrets(), ...OAUTH_ENV };
  const tokensLeft = (keys: string[]) => keys.filter((k) => k.startsWith("oauth:"));
  // 1. Hospitable is answering the renewal when the business disconnects on another instance: the disconnection is
  // complete before the new pair is written.
  {
    let during: (() => Promise<unknown>) | null = null;
    const h = fakeHospitable({
      on: async (c) => {
        const act = c.url.includes("/oauth/token") ? during : null;
        during = null;
        await act?.();
        return undefined;
      },
    });
    const a = makeApp(h, deployment);
    const b = makeApp(h, deployment, undefined, { store: a.store, now: a.clock });
    const { token } = await a.connectOAuth();
    a.advance(12 * 3600_000);
    during = () => b.call("DELETE", "/v1/connect", undefined, auth(token));
    const r = await a.call("GET", CAL, undefined, auth(token));
    assert.equal(r.status, 401);
    assert.match(r.json.error.message, /no longer kept/);
    assert.equal(h.tokenCalls(), 2, "Hospitable did renew");
    assert.deepEqual(tokensLeft(a.watched.keys()), [], "but the new pair is not kept");
  }
  // 2. The business disconnects between Hospitable's answer and the write: the new pair lands in the store after the
  // old one was removed.
  {
    const h = fakeHospitable();
    const { clock, advance, watched } = shared();
    let before: (() => Promise<unknown>) | null = null;
    const late: Kv = {
      ...watched.store,
      set: async (k, v, ttl) => {
        const act = k.includes(":oauth:") ? before : null;
        if (act) before = null;
        await act?.();
        return watched.store.set(k, v, ttl);
      },
    };
    const a = makeApp(h, deployment, undefined, { store: late, now: clock });
    const b = makeApp(h, deployment, undefined, { store: watched.store, now: clock });
    const { token } = await a.connectOAuth();
    advance(12 * 3600_000);
    let disconnect = 0;
    before = async () => void (disconnect = (await b.call("DELETE", "/v1/connect", undefined, auth(token))).status);
    const r = await a.call("GET", CAL, undefined, auth(token));
    assert.equal(disconnect, 200, "the disconnection was answered before the renewal wrote");
    assert.equal(r.status, 401);
    assert.match(r.json.error.message, /no longer kept/);
    assert.equal(h.tokenCalls(), 2);
    assert.deepEqual(tokensLeft(watched.keys()), [], "what the renewal wrote was removed again");
    // What made it so is the kit's own note of the disconnection, asked of the store and not of this instance's
    // memory of a connection that worked a moment ago: there is no second marker.
    assert.ok(watched.keys().includes(`revoked:${a.kit.tokens.open(token)!.id}`));
    assert.ok(!watched.keys().some((k) => k.startsWith("ended:")));
  }
});

test("access token: a renewal is not lost when the store fails once", async () => {
  const h = fakeHospitable();
  const { clock, advance, watched } = shared();
  let failNext = false;
  let failed = 0;
  const flaky: Kv = {
    ...watched.store,
    set: (k, v, ttl) => {
      if (!failNext || !k.includes(":oauth:")) return watched.store.set(k, v, ttl);
      failNext = false;
      failed++;
      return Promise.reject(new Error("store down"));
    },
  };
  const a = makeApp(h, OAUTH_ENV, undefined, { store: flaky, now: clock });
  const { token } = await a.connectOAuth();
  advance(12 * 3600_000);
  failNext = true;
  const cal = () => a.call("GET", CAL, undefined, auth(token));
  assert.equal((await cal()).status, 200);
  assert.equal(failed, 1, "the store did fail once");
  advance(12 * 3600_000);
  assert.equal((await cal()).status, 200);
  assert.equal((h.to("/oauth/token").at(-1)!.body as { refresh_token: string }).refresh_token, "ref-3", "the refresh token of the first renewal was kept");
});

test("a store that fails answers 503 without the error's text, on a call, a booking link and a sign-in page", async () => {
  const h = fakeHospitable();
  const deployment = secrets();
  const up = makeApp(h, deployment);
  const t = await up.connect();
  const link = (await up.call("POST", "/v1/quote", STAY, auth(t))).json.offer.offer.booking.direct_booking_url as string;
  // The same deployment on a store that fails, in words that must not reach anyone.
  const fail = () => Promise.reject(new Error(`secret ${PAT}`));
  const broken: Kv = { durable: true, kind: "broken", get: fail, set: fail, add: fail, delete: fail };
  const errors: unknown[][] = [];
  const log = console.error;
  console.error = (...args: unknown[]) => void errors.push(args);
  try {
    const down = makeApp(h, { ...deployment, REQUIRE_SIGNED_READS: "off" }, undefined, { store: broken });
    const page = await down.browse(link);
    assert.equal(page.status, 503);
    assert.ok(!page.text.includes(PAT));
    const res = await down.handle(new Request("http://localhost/v1/status", { headers: auth(t) }));
    assert.equal(res.status, 503);
    const text = await res.text();
    assert.ok(!text.includes(PAT) && !text.includes("secret"));
    assert.equal(JSON.parse(text).error.code, "upstream_unavailable");
    // A signed call cannot be checked for replay either: 503, never accepted unchecked.
    assert.equal((await down.call("POST", "/v1/connect", { fields: { access_token: PAT } })).status, 503);
    const signIn = makeApp(h, { ...deployment, ...OAUTH_ENV }, undefined, { store: broken });
    const start = await signIn.browse(`/connect?state=${encodeURIComponent(connectState())}&return_url=${encodeURIComponent(RETURN)}`);
    assert.equal(start.status, 503);
    assert.equal(start.location, null);
    assert.ok(!start.text.includes("secret"));
  } finally {
    console.error = log;
  }
  assert.ok(errors.length > 0 && !JSON.stringify(errors).includes(PAT), "logged by name, never with its text");
});
