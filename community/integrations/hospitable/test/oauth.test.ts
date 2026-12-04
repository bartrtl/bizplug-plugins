import { test } from "node:test";
import assert from "node:assert/strict";
import { MemoryKv, type Kv } from "../../kit/src/index.ts";
import { createHospitable, hospitable as adapter } from "../src/app.ts";
import { auth, BASE, connectState, fakeHospitable, makeApp, NOW, OAUTH_ENV, PAT, RETURN, secrets, UNIT, watchedStore } from "./helpers.ts";

const oauthApp = (h = fakeHospitable()) => makeApp(h, OAUTH_ENV);
const startPath = (state: string, ret = RETURN) => `/connect?state=${encodeURIComponent(state)}&return_url=${encodeURIComponent(ret)}`;
const CAL = `/v1/calendar?unit=${UNIT}&from=2027-03-01&to=2027-03-02`;
/** The kinds of entry a store holds: "oauth:abc" is an "oauth". */
const kinds = (keys: string[]) => keys.map((k) => k.replace(/:.*/, "")).sort();
const tokensKept = (keys: string[]) => keys.filter((k) => k.startsWith("oauth:"));

test("redirect connection: BizPlug's state, Hospitable's sign-in, a one-time code, then the connection token", async () => {
  const a = oauthApp();
  const c = await a.connectOAuth();
  // 1. On to Hospitable's authorization page, with a state of the adapter's own and a cookie for this browser.
  assert.equal(c.start.status, 302);
  const to = new URL(c.start.location!);
  assert.equal(to.origin + to.pathname, "https://auth.hospitable.com/oauth/authorize");
  assert.deepEqual(Object.fromEntries(to.searchParams), { client_id: "vendor-id", response_type: "code", state: c.attempt });
  assert.ok(!c.start.location!.includes(c.state), "BizPlug's state is not shown to Hospitable");
  // 2. Hospitable's code is exchanged with the vendor credentials.
  assert.deepEqual(a.hospitable.to("/oauth/token")[0].body, { client_id: "vendor-id", client_secret: "vendor-secret", grant_type: "authorization_code", code: "hosp-code" });
  // 3. Back to BizPlug's return URL, with BizPlug's own state and a code that is not Hospitable's.
  assert.equal(c.back.status, 302);
  const back = new URL(c.back.location!);
  assert.equal(back.origin + back.pathname, RETURN);
  assert.equal(back.searchParams.get("state"), c.state);
  assert.notEqual(c.code, "hosp-code");
  // 4. The code becomes a connection token, once.
  assert.equal(c.response.status, 200);
  assert.match(c.token, /^hsp_/);
  assert.equal(c.response.json.label, "Hospitable: 1 property");
  assert.equal((await a.call("POST", "/v1/connect/token", { code: c.code, state: c.state })).status, 400, "a code works once");
  assert.equal((await a.call("GET", "/v1/units", undefined, auth(c.token))).json.units[0].id, UNIT);
  assert.equal(a.hospitable.to("/v2/properties").at(-1)!.auth, "Bearer acc-2");
  const stored = a.watched.text();
  for (const secret of ["acc-2", "ref-2", c.token, "vendor-secret", c.code, "hosp-code", c.state]) assert.ok(!stored.includes(secret), `${secret} is not stored in the clear`);
});

test("a signed-in connection keeps one thing: Hospitable's tokens, sealed in the store under the connection's id", async () => {
  const a = oauthApp();
  const c = await a.connectOAuth();
  // The connection token names the connection and carries nothing of Hospitable's.
  const conn = a.kit.tokens.open(c.token)!;
  assert.deepEqual(Object.keys(conn).sort(), ["id", "kind", "propertyIds"]);
  assert.deepEqual({ kind: conn.kind, propertyIds: conn.propertyIds }, { kind: "oauth", propertyIds: [] });
  // The sign-in's own entries were used and are gone (the attempt, the code); what marks them as used says nothing.
  assert.deepEqual(kinds(a.watched.keys()), ["exchanged", "oauth", "returned", "state"]);
  assert.deepEqual(tokensKept(a.watched.keys()), [`oauth:${conn.id}`]);
  for (const [key, value] of a.watched.kept) if (!key.includes(":oauth:")) assert.equal(value, "1", key);
  // The tokens are there, sealed: their text never appears, as text or as base64, before or after a renewal.
  const readable = () => {
    const text = a.watched.text();
    return ["acc-2", "ref-2", "acc-3", "ref-3", "accessExpiresAt", "refresh"].filter((s) => text.includes(s) || text.includes(Buffer.from(s).toString("base64url")));
  };
  assert.deepEqual(readable(), []);
  const sealed = a.watched.kept.get(`hospitable:oauth:${conn.id}`)!;
  assert.match(sealed, /^[A-Za-z0-9_-]{60,}$/);
  a.advance(12 * 3600_000);
  assert.equal((await a.call("GET", CAL, undefined, auth(c.token))).status, 200);
  assert.equal(a.hospitable.to("/calendar").at(-1)!.auth, "Bearer acc-3");
  assert.deepEqual(readable(), []);
  assert.notEqual(a.watched.kept.get(`hospitable:oauth:${conn.id}`), sealed, "the renewed pair replaced the old one");
  // Sealed for its own key: put under another connection's key, the entry opens nothing.
  const other = await a.connectOAuth();
  const otherId = a.kit.tokens.open(other.token)!.id;
  await a.store.set(`hospitable:oauth:${otherId}`, a.watched.kept.get(`hospitable:oauth:${conn.id}`)!);
  const moved = await a.call("GET", CAL, undefined, auth(other.token));
  assert.equal(moved.status, 401);
  assert.match(moved.json.error.message, /no longer kept; connect the Hospitable account again/);
  // Once every short lifetime has run out, the tokens are all the store still gives.
  a.advance(16 * 60_000);
  assert.deepEqual(kinds(await a.watched.live()), ["oauth", "oauth"]);
  // Disconnecting forgets them: what is left says only that the connection ended.
  assert.deepEqual((await a.call("DELETE", "/v1/connect", undefined, auth(c.token))).json, { ok: true });
  assert.deepEqual(tokensKept(a.watched.keys()), [`oauth:${otherId}`]);
  assert.ok(a.watched.keys().includes(`revoked:${conn.id}`));
  assert.equal((await a.call("GET", CAL, undefined, auth(c.token))).status, 401);
  // That one note is also what stops a renewal under way on another instance (review.test.ts): nothing else is kept.
  assert.deepEqual(kinds(await a.watched.live()), ["oauth", "revoked"]);
  assert.equal(a.watched.kept.get(`hospitable:revoked:${conn.id}`), "1");
});

test("a signed-in connection's tokens do not stay for good: every renewal keeps them 100 days more, and unused they end by themselves", async () => {
  const DAY = 86_400_000;
  const a = oauthApp();
  const c = await a.connectOAuth();
  const id = a.kit.tokens.open(c.token)!.id;
  // A connection that is used goes on for as long as it is: each renewal writes its tokens again.
  for (let i = 0; i < 4; i++) {
    a.advance(80 * DAY);
    assert.equal((await a.call("GET", "/v1/units", undefined, auth(c.token))).status, 200);
  }
  assert.equal(a.hospitable.tokenCalls(), 5, "the sign-in and four renewals");
  // Left alone, they are there until 100 days after the last renewal (Hospitable's refresh token ended after 90).
  a.advance(100 * DAY - 1000);
  assert.deepEqual(tokensKept(await a.watched.live()), [`oauth:${id}`]);
  a.advance(1000);
  assert.deepEqual(tokensKept(await a.watched.live()), []);
  const late = await a.call("GET", "/v1/units", undefined, auth(c.token));
  assert.equal(late.status, 401);
  assert.match(late.json.error.message, /no longer kept; connect the Hospitable account again/);
  assert.equal(a.hospitable.tokenCalls(), 5, "nothing was asked of Hospitable for it");
});

test("disconnect: when the tokens cannot be removed the call fails, the connection is ended all the same and what is left ends by itself", async () => {
  const DAY = 86_400_000;
  const h = fakeHospitable();
  let now = NOW;
  const clock = () => now;
  const watched = watchedStore(clock);
  let down = false;
  const store: Kv = { ...watched.store, delete: async (k) => (down && k.includes(":oauth:") ? Promise.reject(new Error("store down")) : watched.store.delete(k)) };
  const a = makeApp(h, OAUTH_ENV, undefined, { store, now: clock });
  const c = await a.connectOAuth();
  const id = a.kit.tokens.open(c.token)!.id;
  down = true;
  const r = await a.call("DELETE", "/v1/connect", undefined, auth(c.token));
  // BizPlug then tells the business that the partner could not be told, and to revoke the access in Hospitable too.
  assert.equal(r.status, 503);
  assert.ok(!JSON.stringify(r.json).includes("store down"));
  down = false;
  // The disconnection stands: the token opens nothing, so the tokens left behind serve no caller ...
  assert.ok(watched.keys().includes(`revoked:${id}`));
  assert.equal((await a.call("GET", "/v1/units", undefined, auth(c.token))).status, 401);
  assert.equal((await a.call("DELETE", "/v1/connect", undefined, auth(c.token))).status, 401);
  assert.deepEqual(tokensKept(await watched.live()), [`oauth:${id}`]);
  assert.equal(h.tokenCalls(), 1, "and are never renewed");
  // ... and they do not stay for good.
  now += 100 * DAY;
  assert.deepEqual(tokensKept(await watched.live()), []);
});

test("redirect connection: a state BizPlug did not sign for this listing and return URL goes nowhere", async () => {
  const a = oauthApp();
  const refused = async (state: string, ret = RETURN) => {
    const r = await a.browse(startPath(state, ret));
    assert.equal(r.status, 400);
    assert.equal(r.location, null);
    assert.equal(r.cookie, "");
  };
  await refused(connectState({}, { byStranger: true }));
  await refused(connectState({ listing: "guesty" }));
  await refused(connectState({}, { typ: "bizplug-request+jwt" }));
  await refused(connectState({}, { at: Date.parse("2027-03-01T11:00:00Z") }));
  await refused(connectState({}), "https://www.bizplug.ai/portal/elsewhere");
  await refused(connectState({ return: "https://evil.example/return" }), "https://evil.example/return");
  await refused("not-a-jws");
  await refused("");
  assert.equal(a.hospitable.to("auth.hospitable.com").length, 0);
  assert.deepEqual(a.watched.keys(), [], "and nothing is kept for it");
});

test("redirect connection: only the browser that started may finish, and Hospitable's code is used once", async () => {
  const a = oauthApp();
  const state = connectState();
  const start = await a.browse(startPath(state));
  const attempt = new URL(start.location!).searchParams.get("state")!;
  // Another browser (a link sent to someone) has no cookie: nothing is connected, and the attempt is spent.
  const other = await a.browse(`/oauth/callback?code=hosp-code&state=${attempt}`);
  assert.equal(other.status, 400);
  assert.equal(a.hospitable.tokenCalls(), 0, "Hospitable's code is not exchanged for a stranger's browser");
  assert.equal((await a.browse(`/oauth/callback?code=hosp-code&state=${attempt}`, start.cookie)).status, 400, "spent");

  const again = await a.browse(startPath(connectState()));
  const id = new URL(again.location!).searchParams.get("state")!;
  assert.equal((await a.browse(`/oauth/callback?code=hosp-code&state=${id}`, "bizplug_connect=" + "x".repeat(32))).status, 400, "a wrong cookie");
  const forged = await a.browse(startPath(connectState()));
  const id2 = new URL(forged.location!).searchParams.get("state")!;
  assert.equal((await a.browse(`/oauth/callback?code=hosp-code&state=${id2}`, `bizplug_connect_${id2}=${"x".repeat(32)}`)).status, 400, "the cookie's name with a value that was not given");
  assert.equal(a.hospitable.tokenCalls(), 0);

  const third = await a.browse(startPath(connectState()));
  const id3 = new URL(third.location!).searchParams.get("state")!;
  const [x, y] = await Promise.all([a.browse(`/oauth/callback?code=hosp-code&state=${id3}`, third.cookie), a.browse(`/oauth/callback?code=hosp-code&state=${id3}`, third.cookie)]);
  assert.deepEqual([x.status, y.status].sort(), [302, 400], "two returns at once: one wins");
  assert.equal(a.hospitable.tokenCalls(), 1);
});

test("redirect connection: Hospitable's own button, a refusal and a late return connect nothing", async () => {
  const a = oauthApp();
  const oneClick = await a.browse("/oauth/callback?code=hosp-code");
  assert.equal(oneClick.status, 400);
  assert.match(oneClick.text, /start from Integrations in your BizPlug portal/);
  assert.equal((await a.browse("/oauth/callback?state=abc")).status, 400, "no code: the host did not authorize");
  assert.equal((await a.browse("/oauth/callback?code=hosp-code&state=unknown", "bizplug_connect=" + "x".repeat(32))).status, 400);
  assert.equal((await a.browse(`/oauth/callback?code=hosp-code&state=${"u".repeat(32)}`, `bizplug_connect_${"u".repeat(32)}=${"x".repeat(32)}`)).status, 400, "an attempt nobody started");
  assert.deepEqual(a.watched.keys(), [], "an unknown attempt writes nothing");

  const start = await a.browse(startPath(connectState()));
  const attempt = new URL(start.location!).searchParams.get("state")!;
  const wrong = await a.browse(`/oauth/callback?code=not-hospitables&state=${attempt}`, start.cookie);
  assert.equal(wrong.status, 400);
  assert.match(wrong.text, /refused the authorization code/);
  assert.ok(!wrong.text.includes("<"), "plain text");

  const late = await a.browse(startPath(connectState()));
  const lateId = new URL(late.location!).searchParams.get("state")!;
  a.advance(15 * 60_000 + 1);
  assert.equal((await a.browse(`/oauth/callback?code=hosp-code&state=${lateId}`, late.cookie)).status, 400, "after the state's 15 minutes");
  assert.deepEqual(a.watched.keys().filter((k) => /^(oauth|code):/.test(k)), [], "no tokens and no code were kept");
  assert.deepEqual(await a.watched.live(), [], "and nothing of these attempts is left once their time is up");
});

test("redirect connection: an account with nothing to offer is told so, and its tokens are not kept", async () => {
  const a = makeApp(fakeHospitable({ properties: [] }), OAUTH_ENV);
  const start = await a.browse(startPath(connectState()));
  const back = await a.browse(`/oauth/callback?code=hosp-code&state=${new URL(start.location!).searchParams.get("state")}`, start.cookie);
  assert.equal(back.status, 400);
  assert.match(back.text, /^This Hospitable account has no listed property with a guest capacity\. Start again from Integrations in your BizPlug portal\.$/);
  assert.deepEqual(a.watched.keys().filter((k) => /^(oauth|code):/.test(k)), []);
  assert.ok(!a.watched.text().includes("acc-2"));
});

test("redirect connection: the code is for one state, for 10 minutes; a connection never handed over cannot be used and is removed", async () => {
  const a = oauthApp();
  const kept = () => tokensKept(a.watched.keys());

  const one = await a.signIn();
  assert.equal(kept().length, 1, "kept, pending");
  // Until BizPlug has exchanged the code there is no connection token, and nothing in the store works as one.
  const id = kept()[0].slice("oauth:".length);
  for (const guess of [`hsp_${id}`, `hsp_${a.watched.kept.get(`hospitable:oauth:${id}`)}`, `hsp_${one.code}`, "hsp_guessed-token-0000000000000000"]) {
    assert.equal((await a.call("GET", "/v1/units", undefined, auth(guess))).status, 401, "a pending connection answers nothing");
  }
  assert.equal((await a.call("POST", "/v1/connect/token", { code: one.code, state: connectState() })).status, 400, "another state");
  assert.equal(kept().length, 0, "and the connection is dropped");
  assert.equal((await a.call("POST", "/v1/connect/token", { code: one.code, state: one.state })).status, 400, "the code was spent by the wrong attempt");

  const two = await a.signIn();
  a.advance(10 * 60_000);
  assert.equal((await a.call("POST", "/v1/connect/token", { code: two.code, state: two.state })).status, 400, "10 minutes old");
  // What was kept for it goes with its own short lifetime: a minute after the code's.
  a.advance(60_000);
  assert.deepEqual(tokensKept(await a.watched.live()), []);

  const three = await a.signIn();
  assert.equal((await a.call("POST", "/v1/connect/token", { code: "x".repeat(43), state: three.state })).status, 400, "an unknown code");
  assert.equal((await a.call("POST", "/v1/connect/token", { state: three.state })).status, 400);
  assert.equal((await a.call("POST", "/v1/connect/token", { code: three.code, state: three.state }, { "bizplug-signature": "" })).status, 401, "signed by BizPlug only");
  assert.equal((await a.call("POST", "/v1/connect/token", { code: three.code, state: three.state })).status, 200);
  // Exchanged: now the tokens stay for as long as the connection does.
  a.advance(24 * 3600_000);
  assert.equal(tokensKept(await a.watched.live()).length, 1);
});

test("a one-time code works once, on whichever instance it arrives and however many arrive at once", async () => {
  const hospitable = fakeHospitable();
  const deployment = { ...secrets(), ...OAUTH_ENV };
  const a = makeApp(hospitable, deployment);
  const b = makeApp(hospitable, deployment, undefined, { store: a.store, now: a.clock });
  // The browser came back to one instance; BizPlug's exchange reaches the other.
  const one = await a.signIn();
  const first = await b.call("POST", "/v1/connect/token", { code: one.code, state: one.state });
  assert.equal(first.status, 200);
  assert.equal((await a.call("POST", "/v1/connect/token", { code: one.code, state: one.state })).status, 400);
  assert.equal((await b.call("POST", "/v1/connect/token", { code: one.code, state: one.state })).status, 400);
  assert.equal((await a.call("GET", "/v1/units", undefined, auth(first.json.connection_token))).status, 200, "and the token works on both");
  // The browser may also start on one instance and return to the other.
  const state = connectState();
  const start = await a.browse(startPath(state));
  const back = await b.browse(`/oauth/callback?code=hosp-code&state=${new URL(start.location!).searchParams.get("state")}`, start.cookie);
  assert.equal(back.status, 302);
  const code = new URL(back.location!).searchParams.get("code")!;
  // Two exchanges of one code at the same moment, on two instances: one connection token, not two.
  const both = await Promise.all([a.call("POST", "/v1/connect/token", { code, state }), b.call("POST", "/v1/connect/token", { code, state })]);
  assert.deepEqual(both.map((r) => r.status).sort(), [200, 400]);
  assert.match(both.find((r) => r.status === 400)!.json.error.message, /unknown, used or expired/);
  // An instance of another deployment, even on the same store, cannot exchange a code or open what is kept.
  const stranger = makeApp(hospitable, OAUTH_ENV, undefined, { store: a.store, now: a.clock });
  const three = await a.signIn();
  assert.equal((await stranger.call("POST", "/v1/connect/token", { code: three.code, state: three.state })).status, 400);
  assert.equal((await b.call("POST", "/v1/connect/token", { code: three.code, state: three.state })).status, 200, "and it did not spend the code");
});

test("one way of connecting per adapter: a form without vendor credentials, Hospitable's sign-in with them", async () => {
  const pat = makeApp();
  assert.equal((await pat.browse(startPath(connectState()))).status, 404);
  assert.equal((await pat.browse("/oauth/callback?code=hosp-code&state=x")).status, 404);
  assert.equal((await pat.call("POST", "/v1/connect/token", { code: "c", state: "s" })).status, 404);
  const oauth = oauthApp();
  const r = await oauth.call("POST", "/v1/connect", { fields: { access_token: PAT } });
  assert.equal(r.status, 404);
  assert.equal(r.json.error.code, "not_found");
});

test("a connection made one way keeps working when the adapter changes to the other", async () => {
  const hospitable = fakeHospitable();
  const deployment = secrets();
  const form = makeApp(hospitable, deployment);
  const withPat = await form.connect();
  // The same deployment, now a Hospitable vendor: the token made with the form still opens.
  const signIn = makeApp(hospitable, { ...deployment, ...OAUTH_ENV }, undefined, { store: form.store, now: form.clock });
  assert.equal((await signIn.call("GET", "/v1/units", undefined, auth(withPat))).status, 200);
  const { token } = await signIn.connectOAuth();
  // And back: a signed-in connection is served from its kept tokens for as long as they last.
  const back = makeApp(hospitable, deployment, undefined, { store: form.store, now: form.clock });
  assert.equal((await back.call("GET", CAL, undefined, auth(token))).status, 200);
  form.advance(12 * 3600_000);
  const expired = await back.call("GET", CAL, undefined, auth(token));
  assert.equal(expired.status, 503, "without vendor credentials they cannot be renewed");
  assert.match(expired.json.error.message, /no Hospitable vendor credentials/);
  assert.equal((await signIn.call("GET", CAL, undefined, auth(token))).status, 200);
});

test("access token: reused for 12 hours, renewed 5 minutes early once for concurrent calls, with the new refresh token kept", async () => {
  const a = oauthApp();
  const { token } = await a.connectOAuth();
  assert.equal(a.hospitable.tokenCalls(), 1, "the code exchange");
  await Promise.all([1, 2, 3, 4, 5].map(() => a.call("GET", CAL, undefined, auth(token))));
  assert.equal(a.hospitable.tokenCalls(), 1, "the stored access token is reused");
  a.advance(12 * 3600_000 - 4 * 60_000);
  const rs = await Promise.all([1, 2, 3].map(() => a.call("GET", CAL, undefined, auth(token))));
  assert.deepEqual(rs.map((r) => r.status), [200, 200, 200]);
  assert.equal(a.hospitable.tokenCalls(), 2, "near expiry: one renewal for concurrent calls");
  assert.deepEqual(a.hospitable.to("/oauth/token")[1].body, { client_id: "vendor-id", client_secret: "vendor-secret", grant_type: "refresh_token", refresh_token: "ref-2" });
  assert.equal(a.hospitable.to("/calendar").at(-1)!.auth, "Bearer acc-3");
  a.advance(12 * 3600_000);
  await a.call("GET", CAL, undefined, auth(token));
  assert.equal((a.hospitable.to("/oauth/token")[2].body as { refresh_token: string }).refresh_token, "ref-3", "the refresh token of the last renewal");
  assert.ok(!a.watched.keys().some((k) => k.startsWith("renewing:")), "the claim to renew is given back");
});

test("access token: when the current refresh token is refused, the one before is tried; when both are, the business must reconnect", async () => {
  const a = oauthApp();
  const { token } = await a.connectOAuth();
  a.advance(12 * 3600_000);
  await a.call("GET", CAL, undefined, auth(token)); // now access acc-3, refresh ref-3, previous ref-2
  a.advance(12 * 3600_000);
  a.hospitable.dropRefresh("ref-3");
  assert.equal((await a.call("GET", CAL, undefined, auth(token))).status, 200);
  assert.deepEqual(a.hospitable.to("/oauth/token").slice(-2).map((c) => (c.body as { refresh_token: string }).refresh_token), ["ref-3", "ref-2"]);
  a.advance(12 * 3600_000);
  a.hospitable.dropRefresh("ref-4");
  a.hospitable.dropRefresh("ref-2");
  const r = await a.call("GET", CAL, undefined, auth(token));
  assert.equal(r.status, 401);
  assert.equal(r.json.error.code, "unauthorized");
  assert.match(r.json.error.message, /connect the Hospitable account again/);
});

test("access token: a 401 from Hospitable renews it once and retries, and not again within 10 minutes", async () => {
  const a = oauthApp();
  const { token } = await a.connectOAuth();
  a.hospitable.revoke("acc-2");
  assert.equal((await a.call("GET", CAL, undefined, auth(token))).status, 200, "renewed and retried");
  assert.equal(a.hospitable.tokenCalls(), 2);
  a.hospitable.revoke("acc-3");
  const again = await a.call("GET", CAL, undefined, auth(token));
  assert.equal(again.status, 401);
  assert.equal(a.hospitable.tokenCalls(), 2, "no second renewal within 10 minutes");
  a.advance(10 * 60_000 + 1);
  assert.equal((await a.call("GET", CAL, undefined, auth(token))).status, 200);
  assert.equal(a.hospitable.tokenCalls(), 3);
});

test("Hospitable's sign-in service down is a 503, not a disconnection", async () => {
  let down = false;
  const h = fakeHospitable({ on: (c) => (down && c.url.includes("/oauth/token") ? new Response("busy", { status: 503 }) : undefined) });
  const a = oauthApp(h);
  const { token } = await a.connectOAuth();
  a.advance(12 * 3600_000);
  down = true;
  const r = await a.call("GET", CAL, undefined, auth(token));
  assert.equal(r.status, 503);
  assert.equal(r.json.error.code, "upstream_unavailable");
  down = false;
  assert.equal((await a.call("GET", CAL, undefined, auth(token))).status, 200);
  assert.ok(!a.watched.keys().some((k) => k.startsWith("renewing:")), "a renewal that failed gives its claim back");
});

test("several instances on one store: a renewed token is used by all of them, and one renews at a time", async () => {
  // A refresh token that works once, as Hospitable's does in the end: a second renewal with it would be refused.
  const h = fakeHospitable({ singleUseRefresh: true });
  const deployment = { ...secrets(), ...OAUTH_ENV };
  const a = makeApp(h, deployment);
  const b = makeApp(h, deployment, undefined, { store: a.store, now: a.clock });
  const { token } = await a.connectOAuth();
  // The connection was made on one instance; the other serves it with the same tokens.
  assert.equal((await b.call("GET", CAL, undefined, auth(token))).status, 200);
  assert.equal(h.to("/calendar").at(-1)!.auth, "Bearer acc-2");
  a.advance(12 * 3600_000);
  assert.equal((await a.call("GET", CAL, undefined, auth(token))).status, 200);
  assert.equal(h.tokenCalls(), 2, "one instance renewed");
  assert.equal((await b.call("GET", CAL, undefined, auth(token))).status, 200);
  assert.equal(h.tokenCalls(), 2, "the other uses what it saved instead of renewing again");
  assert.equal(h.to("/calendar").at(-1)!.auth, "Bearer acc-3");
  // Both at the same moment, each with calls of its own waiting: still one renewal.
  a.advance(12 * 3600_000);
  const rs = await Promise.all([a, b, a, b].map((app) => app.call("GET", CAL, undefined, auth(token))));
  assert.deepEqual(rs.map((r) => r.status), [200, 200, 200, 200]);
  assert.equal(h.tokenCalls(), 3, "the code exchange and two renewals in all");
  assert.deepEqual(h.to("/calendar").slice(-4).map((c) => c.auth), Array(4).fill("Bearer acc-4"));
  assert.ok(!a.watched.keys().some((k) => k.startsWith("renewing:")));
  // Disconnected on one instance: the other has no tokens left to use, whatever it remembers.
  assert.equal((await a.call("DELETE", "/v1/connect", undefined, auth(token))).status, 200);
  assert.equal((await b.call("GET", CAL, undefined, auth(token))).status, 401);
});

test("the adapter starts without a store when businesses connect with an access token, and refuses to forget sign-ins", async () => {
  const h = fakeHospitable();
  const env = { ADAPTER_BASE_URL: BASE, ...secrets() };
  const durable: Kv = watchedStore(() => NOW).store;
  // Access tokens: no store anywhere. Everything stay/1 asks of the adapter works from memory.
  const plain = createHospitable({ ...env, ADAPTER_TEST_MODE: "on", ADAPTER_TEST_MODE_FORCE: "on" }, { fetch: h.fetch as never });
  const post = (path: string, body: unknown, token?: string) => plain.handle(new Request(`http://localhost${path}`, { method: "POST", headers: { "bizplug-signature": "test", ...(token ? auth(token) : {}) }, body: JSON.stringify(body) }));
  const token = (await (await post("/v1/connect", { fields: { access_token: PAT } })).json()).connection_token;
  const date = (offset: number) => new Date(Date.now() + offset * 86_400_000).toISOString().slice(0, 10);
  const q = await (await post("/v1/quote", { unit: UNIT, check_in: date(20), check_out: date(22), adults: 2, children: 0 }, token)).json();
  assert.equal(q.state, "quoteable");
  assert.deepEqual(plain.notes, ["businesses connect with a Hospitable Personal Access Token (no HOSPITABLE_CLIENT_ID)"]);
  assert.doesNotThrow(() => createHospitable(env, { store: new MemoryKv() }));

  // Sign-ins: Hospitable replaces a connection's tokens at every renewal, so off localhost they need a store that lasts.
  const refusal = { message: /^HOSPITABLE_CLIENT_ID is set, .* must survive a restart: set STORE_URL=file:\.\/data\/adapters\.db for one machine, or a redis:\/\/ or mongodb:\/\/ address for several \(kit\/README\.md: The store\)$/ };
  assert.throws(() => createHospitable({ ...env, ...OAUTH_ENV }), refusal);
  assert.throws(() => createHospitable({ ...env, ...OAUTH_ENV }, { store: new MemoryKv() }), refusal);
  assert.throws(() => adapter.create({ ...env, ...OAUTH_ENV }, { store: watchedStore(() => NOW, false).store }), refusal);
  try {
    createHospitable({ ...env, ...OAUTH_ENV });
  } catch (e) {
    assert.ok(!(e as Error).message.includes("\n"), "one line");
    assert.ok(!(e as Error).message.includes("vendor-secret"));
  }
  // With one, it starts; and on a developer's machine it starts in memory and says what that means.
  assert.deepEqual(adapter.create({ ...env, ...OAUTH_ENV }, { store: durable }).notes, ["businesses connect by signing in to Hospitable (HOSPITABLE_CLIENT_ID is set)"]);
  const local = createHospitable({ ...env, ...OAUTH_ENV, ADAPTER_BASE_URL: "http://localhost:8787" });
  assert.deepEqual(local.notes, ["businesses connect by signing in to Hospitable (HOSPITABLE_CLIENT_ID is set)", "no STORE_URL: a connection made by signing in ends when this process stops"]);
});
