import { test } from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { MongoStore } from "../src/mongo-store.ts";
import { listener, storeFor } from "../src/server.ts";
import { createApp } from "../src/app.ts";
import { loadConfig } from "../src/config.ts";
import { MemoryStore } from "../src/store.ts";
import { generateKeyPairSync, randomBytes } from "node:crypto";

const cfg = () =>
  loadConfig({
    ADAPTER_BASE_URL: "https://stays.example/guesty",
    ADAPTER_SIGNING_KEY: generateKeyPairSync("ed25519").privateKey.export({ type: "pkcs8", format: "pem" }) as string,
    CONNECTION_SECRET_KEY: randomBytes(32).toString("base64"),
  });

async function serve(handle: (req: Request) => Promise<Response>, fn: (base: string) => Promise<void>) {
  const server = createServer(listener(handle));
  await new Promise<void>((ok) => server.listen(0, "127.0.0.1", ok));
  try {
    await fn(`http://127.0.0.1:${(server.address() as { port: number }).port}`);
  } finally {
    server.closeAllConnections();
    await new Promise((ok) => server.close(ok));
  }
}

test("shared host: only base_url's own path is served", async () => {
  const handle = createApp({ cfg: cfg(), store: new MemoryStore(), fetch: async () => new Response("{}", { status: 500 }) });
  await serve(handle, async (base) => {
    const status = async (path: string) => (await fetch(`${base}${path}`, { headers: { authorization: "Bearer a-token-nobody-has" } })).status;
    assert.equal(await status("/guesty/.well-known/jwks.json"), 200);
    assert.equal(await status("/guesty/v1/status"), 401);
    for (const path of ["/v1/status", "/.well-known/jwks.json", "/guestyx/v1/status", "/lodgify/v1/status", "/guesty//v1/status", "/guesty"]) assert.equal(await status(path), 404, path);
  });
});

test("a store that fails answers 503 on every route, and the server stays up", async () => {
  const down = new Proxy({}, { get: () => async () => { throw new Error("down"); } }) as unknown as MemoryStore;
  const handle = createApp({ cfg: cfg(), store: down, fetch: async () => new Response("{}", { status: 500 }) });
  await serve(handle, async (base) => {
    assert.equal((await fetch(`${base}/guesty/go/00000000-0000-4000-8000-000000000000`, { redirect: "manual" })).status, 503);
    assert.equal((await fetch(`${base}/guesty/v1/status`, { headers: { authorization: "Bearer a-token-nobody-has" } })).status, 503);
    assert.equal((await fetch(`${base}/guesty/.well-known/jwks.json`)).status, 200);
  });
  await serve(async () => { throw new Error("unexpected"); }, async (base) => assert.equal((await fetch(`${base}/x`)).status, 503));
});

test("a database that is down at start is tried again, not left failing until a restart", async () => {
  const store = new MongoStore("mongodb://127.0.0.1:1/?connectTimeoutMS=200", "bizplug_guesty_test");
  const s = store as unknown as { db(): Promise<unknown>; ready: unknown; failedAt: number };
  await assert.rejects(store.connection("x"));
  assert.equal(s.ready, null, "the failed start is not kept");
  await assert.rejects(store.connection("x"), /not reachable/);
  s.failedAt = Date.now() - 6_000;
  const again = s.db();
  assert.notEqual(s.ready, null, "a new attempt was started");
  await assert.rejects(again);
  await store.close();
});

test("connections are kept in memory on localhost in development only", () => {
  const local = new URL("http://127.0.0.1:8787");
  assert.ok(storeFor({}, local) instanceof MemoryStore);
  assert.throws(() => storeFor({ NODE_ENV: "production" }, local), /MONGODB_URI/);
  assert.throws(() => storeFor({}, new URL("https://stays.example/guesty")), /MONGODB_URI/);
});
