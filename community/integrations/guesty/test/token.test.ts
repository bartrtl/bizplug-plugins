/**
 * Guesty's access tokens. Guesty gives a client id five a day, so a token belongs to the client id and secret it was
 * given for: it is asked for once, kept sealed in the store under a name only this deployment can make, used by
 * every connection made with those credentials on every instance that shares the store, and renewed by one of them
 * at a time.
 */
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { test } from "node:test";
import type { Kv } from "../../kit/src/index.ts";
import { auth, CLIENT, CLIENT_ID, CLIENT_SECRET, fakeGuesty, gate, logged, makeApp, secrets, shows, tapped, UNIT } from "./helpers.ts";

const CAL = `/v1/calendar?unit=${UNIT}&from=2027-03-01&to=2027-03-02`;
const DAY = 86_400_000;
const unauthorized = () => new Response(JSON.stringify({ message: "Unauthorized" }), { status: 401 });
/** The name the store keeps the one token under. */
const nameOf = (app: ReturnType<typeof makeApp>) => app.watched.keys().find((k) => k.startsWith("token:"))!.slice("token:".length);
/** How often Guesty's token service was asked, whatever it answered. */
const asked = (guesty: ReturnType<typeof fakeGuesty>) => guesty.to("/oauth2/token").length;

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

test("token: kept sealed, under a name of the client id and secret that only this deployment can make", async () => {
  const guesty = fakeGuesty();
  const deployment = secrets();
  const a = makeApp(guesty, deployment);
  const t = await a.connect();
  const keys = a.watched.keys();
  assert.equal(keys.length, 1);
  assert.match(keys[0], /^token:[A-Za-z0-9_-]{22}$/);
  // The name stands for the credentials, and is the same on every instance of the deployment.
  const name = a.kit.secrets.name(CLIENT_ID, CLIENT_SECRET);
  assert.equal(keys[0], `token:${name}`);
  assert.equal(makeApp(guesty, deployment).kit.secrets.name(CLIENT_ID, CLIENT_SECRET), name);
  // Without the deployment's secret key it cannot be made: another deployment's is another name, and it is no plain
  // hash of the two, so a copy of the store cannot be used to test a guessed secret.
  assert.notEqual(makeApp(guesty).kit.secrets.name(CLIENT_ID, CLIENT_SECRET), name);
  for (const guess of [CLIENT_ID + CLIENT_SECRET, `${CLIENT_ID}:${CLIENT_SECRET}`, `${CLIENT_ID}\n${CLIENT_SECRET}`, `${CLIENT_ID.length}:${CLIENT_ID}${CLIENT_SECRET.length}:${CLIENT_SECRET}`]) {
    for (const algorithm of ["sha256", "sha1", "md5"]) assert.ok(!createHash(algorithm).update(guess).digest("base64url").startsWith(name.slice(0, 16)), `${algorithm} ${guess}`);
  }
  // Neither the client id, the secret nor Guesty's token can be read in what is stored: not as text, not in base64
  // or hex, not in the key and not in the value's own bytes.
  const stored = a.watched.text();
  const value = a.watched.kept.get(`guesty:${keys[0]}`)!;
  const bytes = Buffer.from(value, "base64url").toString("latin1");
  for (const text of ["tok-1", "expiresAt", CLIENT_ID, CLIENT_SECRET, t]) assert.ok(!shows(stored, text) && !bytes.includes(text), text);
  // This deployment's key opens it.
  assert.equal(JSON.parse((await a.kit.secrets.get(keys[0]))!).token, "tok-1");
  // Another deployment's does not, on the very same store.
  const stranger = makeApp(guesty, {}, undefined, { store: a.store, now: a.clock });
  assert.equal(await stranger.kit.secrets.get(keys[0]), null);
  // Nor does it open under another name: a token copied to another client id's entry is nothing there.
  await a.store.set("guesty:token:another-client-id", value);
  assert.equal(await a.kit.secrets.get("token:another-client-id"), null);
  await a.store.delete("guesty:token:another-client-id");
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

test("token: one for a client id and secret, however often a business connects with them, on whichever instance", async () => {
  const guesty = fakeGuesty();
  const deployment = secrets();
  const a = makeApp(guesty, deployment);
  const b = makeApp(guesty, deployment, undefined, { store: a.store, now: a.clock });
  const first = await a.connect();
  const second = await a.connect({ listing_ids: UNIT });
  const third = await b.connect({ booking_url: "https://book.azul.example/stay" });
  assert.equal(new Set([first, second, third]).size, 3, "three connections");
  assert.equal(asked(guesty), 1, "Guesty was asked for one token");
  assert.deepEqual(a.watched.kinds(), ["token"]);
  for (const [app, t] of [[b, first], [a, second], [a, third], [b, third]] as const) assert.equal((await app.call("GET", CAL, undefined, auth(t))).status, 200);
  assert.ok(guesty.to("/v1/").every((c) => c.token === "tok-1"));
  // A day's worth of connecting again (a developer trying things out) costs nothing more.
  for (let i = 0; i < 10; i++) await (i % 2 ? a : b).connect();
  assert.equal(asked(guesty), 1);
  assert.deepEqual(a.watched.kinds(), ["token"]);
});

test("token: what is kept is for the very client id and secret it was given for: with another secret Guesty is asked, and its token is another entry", async () => {
  const NEW_SECRET = "guesty-client-secret-2";
  const guesty = fakeGuesty({ clients: { [CLIENT_ID]: [CLIENT_SECRET, NEW_SECRET], "guesty-client-id-2": CLIENT_SECRET } });
  const a = makeApp(guesty);
  const t = await a.connect();
  // A secret Guesty does not take. Knowing the client id is not enough to be given the kept token: Guesty decides.
  const wrong = await a.call("POST", "/v1/connect", { fields: { client_id: CLIENT_ID, client_secret: "not-the-secret" } });
  assert.equal(wrong.status, 400);
  assert.match(wrong.json.error.message, /Guesty refused this client id and secret/);
  assert.equal(asked(guesty), 2, "Guesty was asked");
  assert.equal(new URLSearchParams(guesty.to("/oauth2/token")[1].body as string).get("client_secret"), "not-the-secret");
  assert.deepEqual(a.watched.kinds(), ["token"], "and nothing was kept for it");
  // A second secret Guesty does take (the business made a new one): Guesty is asked, and the token has its own entry.
  const renewed = await a.connect({ client_secret: NEW_SECRET });
  assert.equal(asked(guesty), 3);
  assert.equal(guesty.tokenCount(), 2);
  // So has another client id with the very same secret.
  const other = await a.connect({ client_id: "guesty-client-id-2" });
  assert.equal(guesty.tokenCount(), 3);
  assert.deepEqual(a.watched.kinds(), ["token", "token", "token"]);
  assert.equal(new Set(a.watched.keys()).size, 3);
  // Each connection calls Guesty with the token of its own credentials.
  for (const [connection, token] of [[t, "tok-1"], [renewed, "tok-2"], [other, "tok-3"], [t, "tok-1"]] as const) {
    assert.equal((await a.call("GET", CAL, undefined, auth(connection))).status, 200);
    assert.equal(guesty.calls.at(-1)!.token, token);
  }
  assert.equal(guesty.tokenCount(), 3);
  // Nothing in the store says which client id or secret an entry is for.
  for (const text of [CLIENT_ID, CLIENT_SECRET, NEW_SECRET, "guesty-client-id-2", "not-the-secret", "tok-1", "tok-2", "tok-3"]) assert.ok(!shows(a.watched.text(), text), text);
});

test("token: when it ends, the instances and connections that share it get one new token between them", async () => {
  const guesty = fakeGuesty();
  const deployment = secrets();
  const a = makeApp(guesty, deployment);
  const b = makeApp(guesty, deployment, undefined, { store: a.store, now: a.clock });
  const t = await a.connect();
  const u = await b.connect();
  await b.call("GET", CAL, undefined, auth(t));
  a.advance(DAY - 4 * 60_000);
  // Both instances at the same moment, for both connections. One asks Guesty; the other waits a quarter of a second
  // and reads the store.
  const answers = await Promise.all([a.call("GET", CAL, undefined, auth(t)), b.call("GET", CAL, undefined, auth(u)), a.call("GET", CAL, undefined, auth(u)), b.call("GET", CAL, undefined, auth(t))]);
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
  // Guesty stops taking tok-1. The first instance to notice replaces it.
  a.advance(11 * 60_000);
  refuse = "tok-1";
  assert.equal((await a.call("GET", CAL, undefined, auth(t))).status, 200);
  assert.equal(guesty.tokenCount(), 2);
  // The other still holds tok-1. Refused, it finds the new one in the store and asks Guesty for nothing.
  assert.equal((await b.call("GET", CAL, undefined, auth(t))).status, 200);
  assert.equal(guesty.tokenCount(), 2);
  assert.equal(guesty.calls.at(-1)!.token, "tok-2");
});

test("token: a refused one is replaced once in ten minutes for a client id, not once for each of its connections", async () => {
  const refused = new Set<string>();
  const guesty = fakeGuesty({ on: (c) => (c.token && refused.has(c.token) ? unauthorized() : undefined) });
  const deployment = secrets();
  const a = makeApp(guesty, deployment);
  const b = makeApp(guesty, deployment, undefined, { store: a.store, now: a.clock });
  const one = await a.connect();
  const two = await b.connect();
  assert.equal(guesty.tokenCount(), 1);
  a.advance(11 * 60_000);
  // Guesty stops taking the token. The first connection to notice has it replaced,
  refused.add("tok-1");
  assert.equal((await a.call("GET", CAL, undefined, auth(one))).status, 200);
  assert.equal(guesty.tokenCount(), 2);
  // and the other connection, on the other instance, finds the new one.
  assert.equal((await b.call("GET", CAL, undefined, auth(two))).status, 200);
  assert.equal(guesty.tokenCount(), 2);
  // Guesty refuses the new one too. Neither connection gets another within ten minutes, on either instance,
  refused.add("tok-2");
  for (const [app, t] of [[a, one], [b, two], [a, two], [b, one]] as const) {
    const r = await app.call("GET", CAL, undefined, auth(t));
    assert.equal(r.status, 401);
    assert.match(r.json.error.message, /Guesty refused the saved access; reconnect the Guesty account/);
  }
  // and connecting again does not get one either.
  const again = await a.call("POST", "/v1/connect", { fields: CLIENT });
  assert.equal(again.status, 401);
  assert.match(again.json.error.message, /Guesty refused the saved access/);
  assert.equal(guesty.tokenCount(), 2, "one forced renewal, not one each");
  assert.equal(asked(guesty), 2);
  // Ten minutes after the last one, one more, for both.
  a.advance(10 * 60_000);
  assert.equal((await b.call("GET", CAL, undefined, auth(two))).status, 200);
  assert.equal((await a.call("GET", CAL, undefined, auth(one))).status, 200);
  assert.equal(guesty.tokenCount(), 3);
});

test("token: while another instance renews, a call waits five seconds at most, then says try again; a claim nobody finished ends by itself", async () => {
  const guesty = fakeGuesty();
  let waits = 0;
  const a = makeApp(guesty, {}, undefined, { sleep: async () => void waits++ });
  const t = await a.connect();
  a.advance(DAY - 4 * 60_000);
  // Another instance took the claim and stopped before it saved anything.
  assert.equal(await a.store.add(`guesty:renewing:${nameOf(a)}`, "1", 15_000), true);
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

test("token: disconnecting one of two connections leaves the other working on the same token; the one that ended can ask Guesty for none", async () => {
  const guesty = fakeGuesty();
  const deployment = secrets();
  const a = makeApp(guesty, deployment);
  const b = makeApp(guesty, deployment, undefined, { store: a.store, now: a.clock });
  const gone = await a.connect();
  const stays = await a.connect();
  // Half a minute before the token must be renewed, the second instance sees both connections work.
  a.advance(DAY - 5 * 60_000 - 30_000);
  for (const t of [gone, stays]) assert.equal((await b.call("GET", CAL, undefined, auth(t))).status, 200);
  assert.deepEqual((await a.call("DELETE", "/v1/connect", undefined, auth(gone))).json, { ok: true });
  // The token is not taken away with the connection: it is the client id's.
  assert.deepEqual(a.watched.kinds(), ["revoked", "token"]);
  assert.equal((await a.call("GET", CAL, undefined, auth(stays))).status, 200);
  assert.equal((await a.call("GET", CAL, undefined, auth(gone))).status, 401);
  assert.equal(guesty.tokenCount(), 1);
  // Now the token must be renewed. The second instance still takes the ended connection for live (it saw it work
  // less than a minute ago), but it asks the store before it would spend one of the day's five: Guesty hears nothing.
  a.advance(31_000);
  const before = guesty.calls.length;
  const r = await b.call("GET", CAL, undefined, auth(gone));
  assert.equal(r.status, 401);
  assert.match(r.json.error.message, /This connection was removed/);
  assert.equal(guesty.calls.length, before, "Guesty was asked nothing");
  // The connection that stays gets the new token, once, for both instances.
  assert.equal((await b.call("GET", CAL, undefined, auth(stays))).status, 200);
  assert.equal((await a.call("GET", CAL, undefined, auth(stays))).status, 200);
  assert.equal(guesty.tokenCount(), 2);
  // Having looked, the second instance knows: the ended connection is refused as any revoked token is.
  assert.match((await b.call("GET", CAL, undefined, auth(gone))).json.error.message, /Unknown or revoked connection token/);
  assert.equal(guesty.tokenCount(), 2);
});

test("token: a connection that waits on a renewal begun for one that has ended is not refused with it", async () => {
  const guesty = fakeGuesty();
  const deployment = secrets();
  const a = makeApp(guesty, deployment);
  const door = gate();
  let hold = false;
  // The second instance's store, with one look at whether a connection has ended held until the test lets it go.
  const slow: Kv = {
    ...a.store,
    get: async (key) => {
      if (hold && key.includes(":revoked:")) {
        hold = false;
        await door.wait();
      }
      return a.store.get(key);
    },
  };
  const b = makeApp(guesty, deployment, undefined, { store: slow, now: a.clock });
  const gone = await a.connect();
  const stays = await a.connect();
  a.advance(DAY - 5 * 60_000 - 30_000);
  for (const t of [gone, stays]) assert.equal((await b.call("GET", CAL, undefined, auth(t))).status, 200);
  await a.call("DELETE", "/v1/connect", undefined, auth(gone));
  a.advance(31_000);
  // The ended connection's call begins the renewal and is held at its look at the store.
  hold = true;
  const first = b.call("GET", CAL, undefined, auth(gone));
  await door.reached;
  // The live connection's call arrives meanwhile, and waits on the renewal under way for its client id.
  const second = b.call("GET", CAL, undefined, auth(stays));
  await new Promise((resolve) => setTimeout(resolve, 50));
  door.open();
  assert.equal((await first).status, 401);
  // That renewal ends without a token, for a reason that is the other connection's alone: this one asks for itself.
  assert.equal((await second).status, 200);
  assert.equal(guesty.tokenCount(), 2);
  assert.equal(guesty.calls.at(-1)!.token, "tok-2");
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
  assert.deepEqual(a.watched.kinds(), ["revoked", "token"]);
});

test("token: a disconnect that arrives while Guesty answers a renewal refuses that call, and the new token stays for the client id's other connections", async () => {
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
  const other = await a.connect();
  a.advance(DAY - 4 * 60_000);
  during = async () => assert.deepEqual((await b.call("DELETE", "/v1/connect", undefined, auth(t))).json, { ok: true });
  const r = await a.call("GET", CAL, undefined, auth(t));
  assert.equal(r.status, 401);
  assert.match(r.json.error.message, /This connection was removed/);
  assert.equal(guesty.tokenCount(), 2, "Guesty had already given the token");
  // It was kept, and no claim is left: the other connection uses it on both instances, and Guesty is not asked again.
  assert.deepEqual(a.watched.kinds(), ["revoked", "token"]);
  assert.equal((await a.call("GET", CAL, undefined, auth(other))).status, 200);
  assert.equal((await b.call("GET", CAL, undefined, auth(other))).status, 200);
  assert.ok(guesty.to("/calendar/").slice(-2).every((c) => c.token === "tok-2"));
  assert.equal(guesty.tokenCount(), 2);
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

test("token: when the store cannot be read, Guesty is asked for nothing: a call answers 503, and so does connecting", async () => {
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
  // Connecting looks for the kept token first, so it stops there too, before Guesty is asked for one.
  const connecting = await logged(() => b.call("POST", "/v1/connect", { fields: CLIENT }));
  assert.equal(connecting.result.status, 503);
  assert.equal(connecting.result.json.error.message, "The adapter could not answer.");
  assert.deepEqual(connecting.lines, ["bizplug-guesty: the store failed while Guesty's access token was looked up Error"]);
  assert.equal(guesty.calls.length, before);
  down = false;
  assert.equal((await b.call("GET", CAL, undefined, auth(t))).status, 200);
  assert.equal((await b.call("POST", "/v1/connect", { fields: CLIENT })).status, 200);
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
  assert.deepEqual(silent.watched.keys(), []);
});

test("token: a disconnect writes that the connection ended and nothing else; Guesty's token is left to end by itself", async () => {
  const guesty = fakeGuesty();
  const deployment = secrets();
  const a = makeApp(guesty, deployment);
  const t = await a.connect();
  /** What the second instance does to the store, without the used request signatures. */
  const done: string[] = [];
  const b = makeApp(guesty, deployment, undefined, { store: tapped(a.store, (op, key) => void (key.includes(":jti:") || done.push(`${op} ${key.replace(/^guesty:/, "").replace(/:.*/, "")}`))), now: a.clock });
  assert.deepEqual((await b.call("DELETE", "/v1/connect", undefined, auth(t))).json, { ok: true });
  assert.deepEqual(done, ["get revoked", "set revoked"]);
  assert.equal((await b.call("GET", CAL, undefined, auth(t))).status, 401);
  // The instance that made the connection a moment ago asks the store again within a minute.
  a.advance(61_000);
  assert.equal((await a.call("GET", CAL, undefined, auth(t))).status, 401);
  // What is left of Guesty's token is sealed, opens for nobody without the client id and its secret, and is gone
  // by itself when the token ends. That the connection ended stays.
  assert.deepEqual(a.watched.kinds(), ["revoked", "token"]);
  assert.ok(!shows(a.watched.text(), "tok-1") && !shows(a.watched.text(), CLIENT_SECRET) && !shows(a.watched.text(), CLIENT_ID));
  a.advance(DAY + 1);
  assert.deepEqual((await a.watched.live()).map((k) => k.replace(/:.*/, "")), ["revoked"]);
  // Connecting again a day later asks Guesty for a new one, as any first connect does.
  await a.connect();
  assert.equal(guesty.tokenCount(), 2);
});
