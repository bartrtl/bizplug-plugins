import { test } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { auth, connectState, fakeHospitable, makeApp, OAUTH_ENV, RETURN, UNIT } from "./helpers.ts";

const sha = (s: string) => createHash("sha256").update(s).digest("hex");
const oauthApp = (h = fakeHospitable()) => makeApp(h, OAUTH_ENV);
const startPath = (state: string, ret = RETURN) => `/connect?state=${encodeURIComponent(state)}&return_url=${encodeURIComponent(ret)}`;
const CAL = `/v1/calendar?unit=${UNIT}&from=2027-03-01&to=2027-03-02`;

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
  const stored = JSON.stringify(await a.store.connectionByTokenHash(sha(c.token)));
  for (const secret of ["acc-2", "ref-2", c.token, "vendor-secret"]) assert.ok(!stored.includes(secret), `${secret} is not stored in the clear`);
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
  assert.equal((a.store as unknown as { connections: Map<string, unknown> }).connections.size, 0);
});

test("redirect connection: the code is for one state, for 10 minutes; a connection never handed over cannot be used and is removed", async () => {
  const a = oauthApp();
  const begin = async () => {
    const state = connectState({}, { at: a.clock() });
    const start = await a.browse(startPath(state));
    const back = await a.browse(`/oauth/callback?code=hosp-code&state=${new URL(start.location!).searchParams.get("state")}`, start.cookie);
    return { state, code: new URL(back.location!).searchParams.get("code")! };
  };
  const connections = () => (a.store as unknown as { connections: Map<string, { id: string; tokenHash: string }> }).connections;

  const one = await begin();
  assert.equal(connections().size, 1, "kept, pending");
  const pending = [...connections().values()][0];
  assert.match(pending.tokenHash, /^pending-/);
  // Even if a pending connection's hash were known, it is not a connection until BizPlug has exchanged the code.
  await a.store.updateConnection(pending.id, { tokenHash: sha("hsp_guessed-token-0000000000000000") });
  assert.equal((await a.call("GET", "/v1/units", undefined, auth("hsp_guessed-token-0000000000000000"))).status, 401, "a pending connection answers nothing");
  assert.equal((await a.call("POST", "/v1/connect/token", { code: one.code, state: connectState() })).status, 400, "another state");
  assert.equal(connections().size, 0, "and the connection is dropped");
  assert.equal((await a.call("POST", "/v1/connect/token", { code: one.code, state: one.state })).status, 400, "the code was spent by the wrong attempt");

  const two = await begin();
  a.advance(10 * 60_000);
  assert.equal((await a.call("POST", "/v1/connect/token", { code: two.code, state: two.state })).status, 400, "10 minutes old");
  assert.equal(await a.store.connection(pending.id), null);

  const three = await begin();
  assert.equal((await a.call("POST", "/v1/connect/token", { code: "x".repeat(43), state: three.state })).status, 400, "an unknown code");
  assert.equal((await a.call("POST", "/v1/connect/token", { state: three.state })).status, 400);
  assert.equal((await a.call("POST", "/v1/connect/token", { code: three.code, state: three.state }, { "bizplug-signature": "" })).status, 401, "signed by BizPlug only");
  assert.equal((await a.call("POST", "/v1/connect/token", { code: three.code, state: three.state })).status, 200);
});

test("one way of connecting per adapter: a form without vendor credentials, Hospitable's sign-in with them", async () => {
  const pat = makeApp();
  assert.equal((await pat.browse(startPath(connectState()))).status, 404);
  assert.equal((await pat.browse("/oauth/callback?code=hosp-code&state=x")).status, 404);
  assert.equal((await pat.call("POST", "/v1/connect/token", { code: "c", state: "s" })).status, 404);
  const oauth = oauthApp();
  const r = await oauth.call("POST", "/v1/connect", { fields: { access_token: "pat-good" } });
  assert.equal(r.status, 404);
  assert.equal(r.json.error.code, "not_found");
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
});
