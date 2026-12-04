/** Where the adapter runs: under a path, behind node:http, on a store that fails, and on which stores it starts at all. */
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { listener, MemoryKv, run, type Running } from "../../kit/src/index.ts";
import { createGuesty, guesty } from "../src/app.ts";
import { auth, BASE, bizplugSignature, brokenStore, CLIENT, CLIENT_ID, CLIENT_SECRET, fakeGuesty, logged, makeApp, NOW, secrets, shows, STAY, UNIT, watchedStore } from "./helpers.ts";

/** What the adapter says when it is asked to start, anywhere but on localhost, on a store that forgets. */
const NEEDS_A_STORE =
  "Guesty gives each client id five access tokens a day, so they must survive a restart: set STORE_URL=file:./data/adapters.db for one machine, or a redis:// or mongodb:// address for several (kit/README.md: The store)";

test("under a path of an address it shares, the adapter answers below that path and nowhere else", async () => {
  const base = "https://stays.example/guesty";
  const app = makeApp(fakeGuesty(), { ADAPTER_BASE_URL: base });
  const server = createServer(listener(app.handle, "bizplug-guesty"));
  await new Promise<void>((ok) => server.listen(0, "127.0.0.1", ok));
  const at = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  try {
    const keys = await fetch(`${at}/guesty/.well-known/jwks.json`);
    assert.equal(keys.status, 200);
    assert.equal((await keys.json()).keys.length, 1);
    assert.deepEqual(await (await fetch(`${at}/guesty`)).json(), { adapter: "guesty", contract: "stay/1", jwks_url: `${base}/.well-known/jwks.json` });
    for (const path of ["/v1/status", "/.well-known/jwks.json", "/guestyx/v1/status", "/lodgify/v1/status", "/guesty//v1/status", "/go/x", "/"]) assert.equal((await fetch(`${at}${path}`)).status, 404, path);
    // BizPlug's calls are signed for the address the listing names, path included, and are answered over HTTP.
    const signed = (method: string, path: string, text = "") => ({ "content-type": "application/json", "bizplug-signature": bizplugSignature(method, path, text, {}, app.clock(), { base }) });
    const fields = JSON.stringify({ fields: { ...CLIENT, booking_url: "https://book.azul.example/stay" } });
    const connected = await fetch(`${at}/guesty/v1/connect`, { method: "POST", headers: signed("POST", "/v1/connect", fields), body: fields });
    assert.equal(connected.status, 200);
    const token = (await connected.json()).connection_token as string;
    const units = await fetch(`${at}/guesty/v1/units`, { headers: { ...signed("GET", "/v1/units"), ...auth(token) } });
    assert.equal((await units.json()).units[0].id, UNIT);
    // A signature made for the address without the path is not this adapter's.
    const elsewhere = await fetch(`${at}/guesty/v1/units`, { headers: { "bizplug-signature": bizplugSignature("GET", "/v1/units", "", {}, app.clock(), { base: "https://stays.example" }), ...auth(token) } });
    assert.equal(elsewhere.status, 401);
    // What it hands out carries the path too: a quote's booking link, and it forwards.
    const stay = JSON.stringify(STAY);
    const quote = await (await fetch(`${at}/guesty/v1/quote`, { method: "POST", headers: { ...signed("POST", "/v1/quote", stay), ...auth(token) }, body: stay })).json();
    const link = quote.offer.offer.booking.direct_booking_url as string;
    assert.ok(link.startsWith(`${base}/go/`), link);
    const go = await fetch(`${at}${new URL(link).pathname}`, { redirect: "manual" });
    assert.equal(go.status, 302);
    assert.ok(go.headers.get("location")!.startsWith("https://book.azul.example/stay?"));
    assert.equal(go.headers.get("referrer-policy"), "no-referrer");
    // What node:http refuses before the adapter is asked.
    assert.equal((await fetch(`${at}/guesty/v1/status`, { method: "PUT" })).status, 405);
  } finally {
    server.closeAllConnections();
    await new Promise((ok) => server.close(ok));
  }
});

test("a store that fails: calls answer 503 and Guesty is asked nothing; what needs no store still answers", async () => {
  const guesty = fakeGuesty();
  const deployment = secrets();
  const up = makeApp(guesty, deployment);
  const t = await up.connect({ booking_url: "https://book.azul.example/stay" });
  const words = `store password ${CLIENT_SECRET}`;
  const down = makeApp(guesty, deployment, undefined, { store: brokenStore(words), now: up.clock });
  const before = guesty.calls.length;
  const { lines } = await logged(async () => {
    // A signed call cannot be checked for a replay, and a connection cannot be checked for having ended.
    for (const r of [await down.call("GET", "/v1/units", undefined, auth(t)), await down.call("POST", "/v1/quote", STAY, auth(t)), await down.call("POST", "/v1/connect", { fields: CLIENT }), await down.call("DELETE", "/v1/connect", undefined, auth(t))]) {
      assert.equal(r.status, 503);
      assert.equal(r.json.error.code, "upstream_unavailable");
      assert.ok(!JSON.stringify(r.json).includes("password") && !JSON.stringify(r.json).includes(CLIENT_SECRET));
    }
  });
  assert.equal(guesty.calls.length, before, "Guesty was asked nothing, and no token was spent");
  assert.ok(lines.length >= 1 && lines.every((l) => /^bizplug-guesty: unexpected error \w+$/.test(l)), lines.join(" | "));
  // The key set and the adapter's own name need no store.
  assert.equal((await down.call("GET", "/.well-known/jwks.json")).status, 200);
  assert.equal((await down.browse("")).status, 200);
  // Neither does a signature that is refused, or a token that is not this adapter's: those are a plain 401.
  assert.equal((await down.call("GET", "/v1/units", undefined, { ...auth(t), "bizplug-signature": "" })).status, 401);
  // The store back, the connection works as before: nothing was changed by the tries.
  assert.equal((await up.call("GET", "/v1/units", undefined, auth(t))).status, 200);
  assert.equal(guesty.tokenCount(), 1);
});

test("anywhere but on localhost, the adapter starts only on a store that survives a restart", async () => {
  const env = { ADAPTER_BASE_URL: BASE, ...secrets() };
  // No store given is memory, and memory forgets: every restart would cost each client id one of its five tokens.
  assert.throws(() => createGuesty(env), { message: NEEDS_A_STORE });
  assert.throws(() => createGuesty(env, { store: new MemoryKv() }), { message: NEEDS_A_STORE });
  assert.throws(() => guesty.create(env, { store: watchedStore(() => NOW, false).store }), { message: NEEDS_A_STORE });
  // One line that says why and names the fix, and nothing of the environment.
  assert.ok(!NEEDS_A_STORE.includes("\n"));
  assert.match(NEEDS_A_STORE, /STORE_URL=file:\.\/data\/adapters\.db .* redis:\/\/ or mongodb:\/\/ .*kit\/README\.md: The store/);
  // Run as a server, the start fails with the same line and nothing listens.
  await assert.rejects(run([guesty], { env, argv: [], port: 0, quiet: true }), { message: NEEDS_A_STORE });
  // Any store that survives a restart will do, and then there is nothing to say.
  assert.deepEqual(createGuesty(env, { store: watchedStore(() => NOW).store }).notes, []);
});

test("started as a server off localhost without a store, it stops with that one line", () => {
  const { ADAPTER_SIGNING_KEY, CONNECTION_SECRET_KEY } = secrets();
  const r = spawnSync(process.execPath, ["src/server.ts"], {
    cwd: new URL("..", import.meta.url),
    env: { PATH: process.env.PATH, ADAPTER_BASE_URL: BASE, ADAPTER_SIGNING_KEY, CONNECTION_SECRET_KEY, PORT: "0", HOST: "127.0.0.1" },
    encoding: "utf8",
    timeout: 30_000,
  });
  assert.equal(r.status, 1, r.stderr);
  assert.ok(r.stderr.split("\n").includes(`bizplug-adapter: ${NEEDS_A_STORE}`), r.stderr);
  assert.equal(r.stdout, "");
  assert.ok(!r.stderr.includes(CONNECTION_SECRET_KEY!) && !r.stderr.includes(ADAPTER_SIGNING_KEY!));
});

test("on localhost it runs on memory, and says what that costs and how to keep the tokens", async () => {
  const fake = fakeGuesty();
  const local = makeApp(fake, { ADAPTER_BASE_URL: "http://localhost:8787" }, undefined, { store: watchedStore(() => NOW, false).store });
  assert.deepEqual(local.notes, [
    "no STORE_URL: Guesty's access tokens are kept in memory, and every restart asks Guesty for a new one per client id (it gives five a day); set STORE_URL=file:./.dev/guesty.db to keep them across restarts",
  ]);
  const t = await local.connect();
  assert.equal((await local.call("GET", "/v1/units", undefined, auth(t))).json.units[0].id, UNIT);
  // With no store handed to it at all, it makes its own memory.
  assert.equal(createGuesty({ ADAPTER_BASE_URL: "http://127.0.0.1:8787", ...secrets() }).notes.length, 1);
});

test("on a file store, Guesty's token survives a restart: the process that starts again asks Guesty for none", async () => {
  const dir = mkdtempSync(join(tmpdir(), "bizplug-guesty-"));
  const fake = fakeGuesty();
  const env = { ADAPTER_BASE_URL: BASE, ...secrets(), STORE_URL: `file:${join(dir, "adapters.db")}`, HOST: "127.0.0.1" };
  const start = () => run([guesty], { env, argv: [], port: 0, quiet: true, fetch: fake.fetch as never });
  /** One call as BizPlug makes it, over HTTP, signed for the listing's address at the real time. */
  const call = async (r: Running, method: string, path: string, body?: unknown, token?: string) => {
    const text = body === undefined ? "" : JSON.stringify(body);
    const res = await fetch(`http://127.0.0.1:${r.port}${path}`, { method, headers: { "content-type": "application/json", "bizplug-signature": bizplugSignature(method, path, text, {}, Date.now()), ...(token ? auth(token) : {}) }, body: text || undefined });
    return { status: res.status, json: await res.json() };
  };
  let running: Running | undefined;
  try {
    running = await start();
    assert.equal(running.store.kind, "file");
    assert.deepEqual(running.apps[0].notes, []);
    const connected = await call(running, "POST", "/v1/connect", { fields: CLIENT });
    assert.equal(connected.status, 200);
    const token = connected.json.connection_token as string;
    assert.equal((await call(running, "GET", "/v1/units", undefined, token)).status, 200);
    await running.close();
    // The machine restarts: nothing is left in memory. The connection is in its token, Guesty's access in the file.
    running = await start();
    assert.equal((await call(running, "GET", "/v1/units", undefined, token)).json.units[0].id, UNIT);
    // A business that connects again with the same client id and secret costs no token either.
    const again = await call(running, "POST", "/v1/connect", { fields: CLIENT });
    assert.equal(again.status, 200);
    assert.notEqual(again.json.connection_token, token);
    assert.equal(fake.to("/oauth2/token").length, 1, "Guesty was asked for one token in all");
    assert.ok(fake.to("/v1/").every((c) => c.token === "tok-1"));
    // A disconnect is remembered across a restart too.
    assert.deepEqual((await call(running, "DELETE", "/v1/connect", undefined, token)).json, { ok: true });
    await running.close();
    running = await start();
    assert.equal((await call(running, "GET", "/v1/units", undefined, token)).status, 401);
    assert.equal((await call(running, "GET", "/v1/units", undefined, again.json.connection_token)).status, 200);
    assert.equal(fake.tokenCount(), 1);
    await running.close();
    running = undefined;
    // What is on the disk: the token's entry under the adapter's own prefix, and nothing that can be read.
    const disk = readdirSync(dir)
      .map((f) => readFileSync(join(dir, f)).toString("latin1"))
      .join("\n");
    assert.ok(disk.includes("guesty:token:"), "the entry is there");
    for (const text of ["tok-1", CLIENT_ID, CLIENT_SECRET, token]) assert.ok(!shows(disk, text), text);
  } finally {
    await running?.close().catch(() => undefined);
    rmSync(dir, { recursive: true, force: true });
  }
});
