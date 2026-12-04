/**
 * Guesty's access tokens. Guesty gives a client id five a day, so a connection's token is asked for once, kept
 * sealed in the store, used by every instance that shares the store, and renewed by one of them at a time.
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import { auth, CLIENT_ID, CLIENT_SECRET, fakeGuesty, logged, makeApp, secrets, tapped, UNIT } from "./helpers.ts";

const CAL = `/v1/calendar?unit=${UNIT}&from=2027-03-01&to=2027-03-02`;
const DAY = 86_400_000;
const unauthorized = () => new Response(JSON.stringify({ message: "Unauthorized" }), { status: 401 });
/** The connection id, as the store names the connection's token. */
const idOf = (app: ReturnType<typeof makeApp>) => app.watched.keys().find((k) => k.startsWith("token:"))!.slice("token:".length);

test("token: one Guesty token for many calls, coalesced, renewed 5 minutes early, one retry on a token 401", async () => {
  let reject401 = 0;
  const g = fakeGuesty({ on: (c) => (c.path === "/v1/listings" && reject401-- > 0 ? unauthorized() : undefined) });
  const a = makeApp(g);
  const t = await a.connect();
  assert.equal(g.tokenCount(), 1, "connect fetched one token");
  await Promise.all([1, 2, 3, 4, 5].map(() => a.call("GET", CAL, undefined, auth(t))));
  assert.equal(g.tokenCount(), 1, "the kept token is reused");
  a.advance(DAY - 4 * 60_000);
  const near = await Promise.all([1, 2, 3].map(() => a.call("GET", CAL, undefined, auth(t))));
  assert.ok(near.every((r) => r.status === 200));
  assert.equal(g.tokenCount(), 2, "near expiry: one new token for concurrent calls");
  // A token Guesty no longer accepts: one new token and one retry, then not again within 10 minutes.
  a.advance(11 * 60_000);
  reject401 = 1;
  assert.equal((await a.call("GET", "/v1/status", undefined, auth(t))).status, 200);
  assert.equal(g.tokenCount(), 3);
  // (A minute on: the status reads the account again instead of answering from what it just read.)
  a.advance(61_000);
  reject401 = 2;
  const again = await a.call("GET", "/v1/status", undefined, auth(t));
  assert.equal(again.status, 401);
  assert.match(again.json.error.message, /Guesty refused the saved access; reconnect the Guesty account/);
  assert.equal(g.tokenCount(), 3, "no second token within 10 minutes");
  // Ten minutes after the last one, a refused token is replaced again.
  a.advance(10 * 60_000);
  reject401 = 1;
  assert.equal((await a.call("GET", "/v1/status", undefined, auth(t))).status, 200);
  assert.equal(g.tokenCount(), 4);
  // What the renewals left in the store: the token, and no claim.
  assert.deepEqual(a.watched.kinds(), ["token"]);
});

test("token: kept sealed under the connection's own name, and opened only by this deployment", async () => {
  const guesty = fakeGuesty();
  const deployment = secrets();
  const a = makeApp(guesty, deployment);
  const t = await a.connect();
  const keys = a.watched.keys();
  assert.equal(keys.length, 1);
  assert.match(keys[0], /^token:[A-Za-z0-9_-]{16}$/);
  // Neither the token's text nor anything of the connection can be read in what is stored.
  const value = a.watched.kept.get(`guesty:${keys[0]}`)!;
  const bytes = Buffer.from(value, "base64url").toString("latin1");
  for (const text of ["tok-1", "expiresAt", CLIENT_ID, CLIENT_SECRET, t]) assert.ok(!value.includes(text) && !bytes.includes(text) && !a.watched.text().includes(text), text);
  // This deployment's key opens it.
  assert.equal(JSON.parse((await a.kit.secrets.get(keys[0]))!).token, "tok-1");
  // Another deployment's does not, on the very same store.
  const stranger = makeApp(guesty, {}, undefined, { store: a.store, now: a.clock });
  assert.equal(await stranger.kit.secrets.get(keys[0]), null);
  // Nor does it open under another name: a token copied to another connection's entry is nothing there.
  await a.store.set("guesty:token:another-connection", value);
  assert.equal(await a.kit.secrets.get("token:another-connection"), null);
  await a.store.delete("guesty:token:another-connection");
  // It ends with the token: a day on, the store answers nothing for it.
  a.advance(DAY + 1);
  assert.deepEqual(await a.watched.live(), []);
});

test("token: a second instance on the same store uses the token the first one got; one on its own store asks for its own", async () => {
  const guesty = fakeGuesty();
  const deployment = secrets();
  const a = makeApp(guesty, deployment);
  const t = await a.connect();
  let reads = 0;
  const b = makeApp(guesty, deployment, undefined, { store: tapped(a.store, (op, key) => void (op === "get" && key.includes(":token:") && reads++)), now: a.clock });
  for (let i = 0; i < 5; i++) assert.equal((await b.call("GET", CAL, undefined, auth(t))).status, 200);
  assert.equal(guesty.tokenCount(), 1, "Guesty was not asked for another");
  assert.ok(guesty.to("/v1/").every((c) => c.token === "tok-1"));
  // It read the store for it once, then used what it held; and it wrote nothing.
  assert.equal(reads, 1);
  assert.deepEqual(a.watched.kinds(), ["token"]);
  // An instance that does not share the store cannot know it, and costs one of the day's five.
  const alone = makeApp(guesty, deployment);
  assert.equal((await alone.call("GET", CAL, undefined, auth(t))).status, 200);
  assert.equal(guesty.tokenCount(), 2);
  assert.deepEqual(alone.watched.kinds(), ["token"]);
});

test("token: each connection has its own, also two connections of one Guesty account", async () => {
  const guesty = fakeGuesty();
  const a = makeApp(guesty);
  const first = await a.connect();
  const second = await a.connect();
  assert.notEqual(first, second);
  assert.equal(guesty.tokenCount(), 2, "connecting an account again costs one of its five tokens of the day");
  assert.deepEqual(a.watched.kinds(), ["token", "token"]);
  // Disconnecting one leaves the other's alone.
  await a.call("DELETE", "/v1/connect", undefined, auth(first));
  assert.deepEqual(a.watched.kinds(), ["revoked", "token"]);
  assert.equal((await a.call("GET", CAL, undefined, auth(second))).status, 200);
  assert.equal(guesty.tokenCount(), 2);
});

test("token: when it ends, the instances that share the store get one new token between them", async () => {
  const guesty = fakeGuesty();
  const deployment = secrets();
  const a = makeApp(guesty, deployment);
  const b = makeApp(guesty, deployment, undefined, { store: a.store, now: a.clock });
  const t = await a.connect();
  await b.call("GET", CAL, undefined, auth(t));
  a.advance(DAY - 4 * 60_000);
  // Both at the same moment, twice each. One asks Guesty; the other waits a quarter of a second and reads the store.
  const answers = await Promise.all([a.call("GET", CAL, undefined, auth(t)), b.call("GET", CAL, undefined, auth(t)), a.call("GET", CAL, undefined, auth(t)), b.call("GET", CAL, undefined, auth(t))]);
  assert.deepEqual(answers.map((r) => r.status), [200, 200, 200, 200]);
  assert.equal(guesty.tokenCount(), 2);
  assert.ok(guesty.to("/calendar/").slice(-4).every((c) => c.token === "tok-2"));
  assert.deepEqual(a.watched.kinds(), ["token"]);
});

test("token: one that another instance already replaced is not replaced again", async () => {
  let refuse = "";
  const guesty = fakeGuesty({ on: (c) => (refuse && c.token === refuse ? unauthorized() : undefined) });
  const deployment = secrets();
  const a = makeApp(guesty, deployment);
  const b = makeApp(guesty, deployment, undefined, { store: a.store, now: a.clock });
  const t = await a.connect();
  await b.call("GET", CAL, undefined, auth(t));
  // Guesty stops taking tok-1 (the business made new keys, say). The first instance to notice replaces it.
  a.advance(11 * 60_000);
  refuse = "tok-1";
  assert.equal((await a.call("GET", CAL, undefined, auth(t))).status, 200);
  assert.equal(guesty.tokenCount(), 2);
  // The other still holds tok-1. Refused, it finds the new one in the store and asks Guesty for nothing.
  assert.equal((await b.call("GET", CAL, undefined, auth(t))).status, 200);
  assert.equal(guesty.tokenCount(), 2);
  assert.equal(guesty.calls.at(-1)!.token, "tok-2");
});

test("token: while another instance renews, a call waits five seconds at most, then says try again; a claim nobody finished ends by itself", async () => {
  const guesty = fakeGuesty();
  let waits = 0;
  const a = makeApp(guesty, {}, undefined, { sleep: async () => void waits++ });
  const t = await a.connect();
  a.advance(DAY - 4 * 60_000);
  // Another instance took the claim and stopped before it saved anything.
  assert.equal(await a.store.add(`guesty:renewing:${idOf(a)}`, "1", 15_000), true);
  const r = await a.call("GET", CAL, undefined, auth(t));
  assert.equal(r.status, 503);
  assert.match(r.json.error.message, /Guesty's access for this connection is being renewed; try again shortly/);
  assert.equal(r.headers.get("retry-after"), "5");
  assert.equal(waits, 20, "20 looks, a quarter of a second apart");
  assert.equal(guesty.tokenCount(), 1, "it did not ask Guesty behind the other's back");
  // The claim ends after 15 seconds; the next call renews.
  a.advance(15_001);
  assert.equal((await a.call("GET", CAL, undefined, auth(t))).status, 200);
  assert.equal(guesty.tokenCount(), 2);
});

test("token: none is asked for a connection that was disconnected on another instance", async () => {
  const guesty = fakeGuesty();
  const deployment = secrets();
  const a = makeApp(guesty, deployment);
  const b = makeApp(guesty, deployment, undefined, { store: a.store, now: a.clock });
  const t = await a.connect();
  // The second instance sees the connection work, on a call that never reaches Guesty: it holds no token yet.
  assert.equal((await b.call("GET", "/v1/calendar?unit=x&from=bad&to=bad", undefined, auth(t))).status, 400);
  await a.call("DELETE", "/v1/connect", undefined, auth(t));
  // For a minute it still takes the token for live. It needs Guesty's access token now, finds none, and looks
  // at the store before it would spend one.
  const before = guesty.calls.length;
  const r = await b.call("GET", CAL, undefined, auth(t));
  assert.equal(r.status, 401);
  assert.match(r.json.error.message, /This connection was removed/);
  assert.equal(guesty.calls.length, before, "Guesty was asked nothing");
  assert.equal(guesty.tokenCount(), 1);
  // Having looked, it knows: the next call is refused as any revoked token is.
  assert.match((await b.call("GET", CAL, undefined, auth(t))).json.error.message, /Unknown or revoked connection token/);
  assert.deepEqual(a.watched.kinds(), ["revoked"]);
});

test("token: a refused one is not replaced for a connection that was disconnected meanwhile", async () => {
  let refuse = false;
  const guesty = fakeGuesty({ on: (c) => (refuse && c.path.includes("/calendar/") ? unauthorized() : undefined) });
  const deployment = secrets();
  const a = makeApp(guesty, deployment);
  const b = makeApp(guesty, deployment, undefined, { store: a.store, now: a.clock });
  const t = await a.connect();
  a.advance(11 * 60_000);
  assert.equal((await b.call("GET", CAL, undefined, auth(t))).status, 200);
  await a.call("DELETE", "/v1/connect", undefined, auth(t));
  refuse = true;
  const r = await b.call("GET", CAL, undefined, auth(t));
  assert.equal(r.status, 401);
  assert.match(r.json.error.message, /This connection was removed/);
  assert.equal(guesty.tokenCount(), 1);
  assert.deepEqual(a.watched.kinds(), ["revoked"]);
});

test("token: a disconnect that arrives while Guesty answers a renewal leaves nothing of the connection but that it ended", async () => {
  let during: (() => Promise<void>) | null = null;
  const guesty = fakeGuesty({
    on: async (c) => {
      const run = c.path === "/oauth2/token" ? during : null;
      if (run) {
        during = null;
        await run();
      }
      return undefined;
    },
  });
  const deployment = secrets();
  const a = makeApp(guesty, deployment);
  const b = makeApp(guesty, deployment, undefined, { store: a.store, now: a.clock });
  const t = await a.connect();
  a.advance(DAY - 4 * 60_000);
  during = async () => assert.deepEqual((await b.call("DELETE", "/v1/connect", undefined, auth(t))).json, { ok: true });
  const r = await a.call("GET", CAL, undefined, auth(t));
  assert.equal(r.status, 401);
  assert.match(r.json.error.message, /This connection was removed/);
  assert.equal(guesty.tokenCount(), 2, "Guesty had already given the token");
  // The new token was written and then taken away again: no entry of the connection is left, and no claim.
  assert.deepEqual(a.watched.kinds(), ["revoked"]);
  assert.equal((await a.call("GET", CAL, undefined, auth(t))).status, 401);
});

test("token: a renewed one that cannot be written is still used; the write is tried twice, and a failure is logged without the token", async () => {
  const guesty = fakeGuesty();
  const deployment = secrets();
  const a = makeApp(guesty, deployment);
  const t = await a.connect();
  let failing = 0;
  const flaky = tapped(a.store, (op, key) => {
    if (op === "set" && key.includes(":token:") && failing-- > 0) throw new Error("store down");
  });
  const b = makeApp(guesty, deployment, undefined, { store: flaky, now: a.clock });
  a.advance(DAY - 4 * 60_000);
  failing = 1;
  assert.equal((await b.call("GET", CAL, undefined, auth(t))).status, 200);
  assert.equal(guesty.tokenCount(), 2);
  // Written at the second try: the first instance finds it and asks Guesty for none.
  assert.equal((await a.call("GET", CAL, undefined, auth(t))).status, 200);
  assert.equal(guesty.tokenCount(), 2);
  assert.equal(guesty.calls.at(-1)!.token, "tok-2");
  // When it cannot be written at all, the instance that got it goes on with it and says so.
  a.advance(DAY - 4 * 60_000);
  failing = 2;
  const { result, lines } = await logged(() => b.call("GET", CAL, undefined, auth(t)));
  assert.equal(result.status, 200);
  assert.equal(guesty.tokenCount(), 3);
  assert.equal(guesty.calls.at(-1)!.token, "tok-3");
  assert.deepEqual(lines, ["bizplug-guesty: Guesty's access token could not be written to the store"]);
  // The other instance cannot find it, and asks for one of its own.
  assert.equal((await a.call("GET", CAL, undefined, auth(t))).status, 200);
  assert.equal(guesty.tokenCount(), 4);
});

test("token: when the store cannot be read, Guesty is asked for nothing and the call answers 503", async () => {
  const guesty = fakeGuesty();
  const deployment = secrets();
  const a = makeApp(guesty, deployment);
  const t = await a.connect();
  let down = true;
  const flaky = tapped(a.store, (_op, key) => {
    if (down && key.includes(":token:")) throw new Error(`store down ${CLIENT_SECRET}`);
  });
  const b = makeApp(guesty, deployment, undefined, { store: flaky, now: a.clock });
  const before = guesty.calls.length;
  const { result: r, lines } = await logged(() => b.call("GET", CAL, undefined, auth(t)));
  assert.equal(r.status, 503);
  assert.deepEqual(r.json, { error: { code: "upstream_unavailable", message: "The adapter could not answer." } });
  // A new token asked for without the store would spend the day's five unseen.
  assert.equal(guesty.calls.length, before);
  assert.deepEqual(lines, ["bizplug-guesty: the store failed while Guesty's access token was looked up Error"]);
  down = false;
  assert.equal((await b.call("GET", CAL, undefined, auth(t))).status, 200);
  assert.equal(guesty.tokenCount(), 1);
});

test("token: Guesty's limit of new tokens, and credentials it no longer takes, are said as they are", async () => {
  const opts: { tokenStatus?: number } = {};
  const guesty = fakeGuesty(opts);
  const a = makeApp(guesty);
  const t = await a.connect();
  a.advance(DAY - 4 * 60_000);
  // The day's five are spent: come back in an hour, not at once.
  opts.tokenStatus = 429;
  const spent = await a.call("GET", CAL, undefined, auth(t));
  assert.equal(spent.status, 503);
  assert.match(spent.json.error.message, /limit of new access tokens for this client id is reached; it resets within 24 hours/);
  assert.equal(spent.headers.get("retry-after"), "3600");
  // The business deleted this client in Guesty: only connecting again helps.
  opts.tokenStatus = 401;
  const gone = await a.call("GET", CAL, undefined, auth(t));
  assert.equal(gone.status, 401);
  assert.match(gone.json.error.message, /Guesty refused the saved client id and secret; reconnect the Guesty account/);
  // Neither left a claim behind: the next call asks Guesty at once, and gets one.
  opts.tokenStatus = undefined;
  assert.equal((await a.call("GET", CAL, undefined, auth(t))).status, 200);
  assert.equal(guesty.tokenCount(), 2);
  assert.deepEqual(a.watched.kinds(), ["token"]);
});

test("token: an answer of Guesty's token service that cannot be read is a 503, and connects nothing", async () => {
  for (const answer of [() => new Response("<html>Sign in</html>", { status: 200 }), () => Response.json({ token_type: "Bearer" }), () => new Response("upstream timeout", { status: 504 })]) {
    const a = makeApp(fakeGuesty({ on: (c) => (c.path === "/oauth2/token" ? answer() : undefined) }));
    const r = await a.call("POST", "/v1/connect", { fields: { client_id: CLIENT_ID, client_secret: CLIENT_SECRET } });
    assert.equal(r.status, 503);
    assert.equal(r.json.error.code, "upstream_unavailable");
    assert.deepEqual(a.watched.keys(), []);
  }
  // Guesty not answering at all is the same.
  const silent = makeApp(
    fakeGuesty({
      on: (c) => {
        if (c.path === "/oauth2/token") throw new Error("connect ETIMEDOUT");
        return undefined;
      },
    }),
  );
  const r = await silent.call("POST", "/v1/connect", { fields: { client_id: CLIENT_ID, client_secret: CLIENT_SECRET } });
  assert.equal(r.status, 503);
  assert.equal(r.json.error.message, "Guesty did not answer.");
});

test("token: a disconnect holds although the stored token cannot be deleted", async () => {
  const guesty = fakeGuesty();
  const deployment = secrets();
  const a = makeApp(guesty, deployment);
  const t = await a.connect();
  const flaky = tapped(a.store, (op, key) => {
    if (op === "delete" && key.includes(":token:")) throw new Error("store down");
  });
  const b = makeApp(guesty, deployment, undefined, { store: flaky, now: a.clock });
  const { result, lines } = await logged(() => b.call("DELETE", "/v1/connect", undefined, auth(t)));
  assert.deepEqual(result.json, { ok: true });
  assert.deepEqual(lines, ["bizplug-guesty: a disconnected connection's access token could not be deleted from the store"]);
  assert.equal((await b.call("GET", CAL, undefined, auth(t))).status, 401);
  assert.equal((await a.call("GET", CAL, undefined, auth(t))).status, 401);
  // What is left is sealed, and gone by itself when the token ends.
  a.advance(DAY + 1);
  assert.deepEqual(await a.watched.live(), [`revoked:${idOf(a)}`]);
});
