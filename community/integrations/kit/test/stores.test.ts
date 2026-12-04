// One suite for every store: whatever holds the little an adapter remembers must behave the same.
//   memory and file always run; Redis runs when a redis-server is installed (or TEST_REDIS_URL names one);
//   MongoDB runs when TEST_MONGODB_URI names one and the `mongodb` package can be found.
import assert from "node:assert/strict";
import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, describe, test } from "node:test";
import { MemoryKv, openStore, scoped, type Kv } from "../src/index.ts";
import { openMongoKv, type MongoDriver } from "../src/store-mongo.ts";
import { openRedisKv, parseReply } from "../src/store-redis.ts";

const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));
const dir = mkdtempSync(join(tmpdir(), "kit-stores-"));
const children: ChildProcess[] = [];
after(() => {
  for (const c of children) c.kill("SIGKILL");
  rmSync(dir, { recursive: true, force: true });
});

const freePort = () =>
  new Promise<number>((ok) => {
    const s = createServer().listen(0, "127.0.0.1", () => {
      const { port } = s.address() as { port: number };
      s.close(() => ok(port));
    });
  });

async function startRedis(port: number, password?: string, tls?: { cert: string; key: string }): Promise<ChildProcess> {
  // With `tls` the port speaks TLS only, as a managed Redis does.
  const listen = tls ? ["--port", "0", "--tls-port", String(port), "--tls-cert-file", tls.cert, "--tls-key-file", tls.key, "--tls-ca-cert-file", tls.cert, "--tls-auth-clients", "no"] : ["--port", String(port)];
  const child = spawn("redis-server", [...listen, "--bind", "127.0.0.1", "--save", "", "--appendonly", "no", "--dir", dir, ...(password ? ["--requirepass", password] : [])], { stdio: "ignore" });
  children.push(child);
  for (let i = 0; i < 100; i++) {
    if (child.exitCode !== null) throw new Error("redis-server stopped");
    const up = await new Promise<boolean>((ok) => {
      const s = createServer();
      s.once("error", () => ok(true)).listen(port, "127.0.0.1", () => s.close(() => ok(false)));
    });
    if (up) return child;
    await wait(50);
  }
  throw new Error("redis-server did not start");
}

const hasRedis = Boolean(process.env.TEST_REDIS_URL) || spawnSync("redis-server", ["--version"]).status === 0;
let n = 0;
const key = (name: string) => `t${process.pid}-${Date.now()}-${n++}:${name}`;

/** What every store must do. `open` gives a handle on the same data each time it is called. */
function conformance(name: string, open: () => Promise<Kv>, opts: { durable: boolean; skip?: boolean | string }) {
  describe(name, { skip: opts.skip }, () => {
    let kv: Kv;
    const store = async () => (kv ??= await open());
    after(async () => kv?.close?.());

    test("says what it is", async () => {
      const s = await store();
      assert.equal(s.durable, opts.durable);
      assert.match(s.kind, /^(memory|file|redis|mongodb)$/);
    });

    test("get, set, overwrite and delete", async () => {
      const s = await store();
      const k = key("a");
      assert.equal(await s.get(k), null);
      await s.set(k, "one");
      assert.equal(await s.get(k), "one");
      await s.set(k, "two");
      assert.equal(await s.get(k), "two");
      await s.delete(k);
      assert.equal(await s.get(k), null);
      await s.delete(k);
    });

    test("values come back as they went in: empty, long, any script; keys too", async () => {
      const s = await store();
      for (const v of ["", " ", "héllo ✓ 日本語 🙂", "line\nbreak\r\n\ttab", "x".repeat(20_000), '{"a":[1,2,{"b":null}]}']) {
        const k = key("v");
        await s.set(k, v);
        assert.equal(await s.get(k), v);
      }
      const odd = key("clé:ключ/鍵 with space");
      await s.set(odd, "found");
      assert.equal(await s.get(odd), "found");
    });

    test("a value with a time to live is gone after it, and one without stays", async () => {
      const s = await store();
      const short = key("short");
      const long = key("long");
      await s.set(short, "soon gone", 150);
      await s.set(long, "stays");
      assert.equal(await s.get(short), "soon gone");
      await wait(260);
      assert.equal(await s.get(short), null);
      assert.equal(await s.get(long), "stays");
      // Written again with a time to live, a value that had none now ends too.
      await s.set(long, "now ends", 150);
      await wait(260);
      assert.equal(await s.get(long), null);
    });

    test("add writes only when the key is absent or its time is up", async () => {
      const s = await store();
      const k = key("once");
      assert.equal(await s.add(k, "first", 200), true);
      assert.equal(await s.add(k, "second", 200), false);
      assert.equal(await s.get(k), "first");
      await wait(320);
      assert.equal(await s.add(k, "third", 5000), true, "its time was up");
      assert.equal(await s.get(k), "third");
      await s.delete(k);
      assert.equal(await s.add(k, "fourth", 5000), true, "it was deleted");
      const kept = key("kept");
      await s.set(kept, "no end");
      assert.equal(await s.add(kept, "x", 5000), false, "a value without an end is never replaced by add");
      assert.equal(await s.get(kept), "no end");
    });

    test("of many callers adding the same key at once, exactly one wins, also over two connections", async () => {
      const s = await store();
      const k = key("race");
      const wins = await Promise.all(Array.from({ length: 60 }, (_, i) => s.add(k, `caller ${i}`, 5000)));
      assert.equal(wins.filter(Boolean).length, 1);
      assert.equal(await s.get(k), `caller ${wins.indexOf(true)}`);
      if (!opts.durable) return;
      const other = await open();
      try {
        const k2 = key("race2");
        const both = await Promise.all(Array.from({ length: 60 }, (_, i) => (i % 2 ? s : other).add(k2, `caller ${i}`, 5000)));
        assert.equal(both.filter(Boolean).length, 1);
      } finally {
        await other.close?.();
      }
    });

    test("many calls at once each get their own answer", async () => {
      const s = await store();
      const keys = Array.from({ length: 300 }, (_, i) => key(`many${i}`));
      await Promise.all(keys.map((k, i) => s.set(k, `value ${i}`, 10_000)));
      const got = await Promise.all(keys.map((k) => s.get(k)));
      assert.deepEqual(got, keys.map((_, i) => `value ${i}`));
    });

    test("a prefix keeps one adapter's entries from another's", async () => {
      const s = await store();
      const p = key("");
      const a = scoped(s, `${p}lodgify:`);
      const b = scoped(s, `${p}guesty:`);
      await a.set("k", "a's");
      assert.equal(await b.get("k"), null);
      assert.equal(await b.add("k", "b's", 5000), true);
      assert.equal(await a.get("k"), "a's");
      await b.delete("k");
      assert.equal(await a.get("k"), "a's");
    });

    test("what was written is there after closing and opening again", { skip: !opts.durable }, async () => {
      const s = await store();
      const k = key("kept");
      await s.set(k, "survives");
      const again = await open();
      try {
        assert.equal(await again.get(k), "survives");
      } finally {
        await again.close?.();
      }
    });
  });
}

conformance("memory", async () => new MemoryKv(), { durable: false });
conformance("file (node:sqlite)", () => openStore({ STORE_URL: `file:${join(dir, "kit.db")}` }), { durable: true });

const redisPort = await freePort();
const redisUrl = process.env.TEST_REDIS_URL || `redis://127.0.0.1:${redisPort}/1`;
if (hasRedis && !process.env.TEST_REDIS_URL) await startRedis(redisPort);
conformance("redis", () => openStore({ STORE_URL: redisUrl }), { durable: true, skip: hasRedis ? false : "no redis-server here and no TEST_REDIS_URL" });

// The same suite over TLS (rediss://), as a managed Redis is reached: a certificate made here for "localhost" by
// openssl, trusted only by this test. Skipped where openssl is missing or this redis-server has no TLS.
const tlsFiles = { cert: join(dir, "redis-cert.pem"), key: join(dir, "redis-key.pem") };
const tlsPort = await freePort();
let tlsCa: Buffer | null = null;
if (hasRedis && !process.env.TEST_REDIS_URL) {
  const made = spawnSync("openssl", ["req", "-x509", "-newkey", "ec", "-pkeyopt", "ec_paramgen_curve:prime256v1", "-nodes", "-keyout", tlsFiles.key, "-out", tlsFiles.cert, "-days", "2", "-subj", "/CN=localhost", "-addext", "subjectAltName=DNS:localhost"], { stdio: "ignore" });
  if (made.status === 0) {
    try {
      await startRedis(tlsPort, "tls-pass", tlsFiles);
      tlsCa = readFileSync(tlsFiles.cert);
    } catch {
      tlsCa = null;
    }
  }
}
conformance("redis over TLS (rediss://)", () => openRedisKv(`rediss://:tls-pass@localhost:${tlsPort}/2`, { ca: tlsCa! }), { durable: true, skip: tlsCa ? false : "no redis-server with TLS, or no openssl, here" });

test("rediss://: a certificate that is not trusted, or is for another name, is refused", { skip: !tlsCa }, async () => {
  // The same server and password, without this test's authority: the certificate is nobody's.
  await assert.rejects(openRedisKv(`rediss://:tls-pass@localhost:${tlsPort}`), /not reachable/);
  // Trusted, but the certificate is for "localhost", not for this address.
  await assert.rejects(openRedisKv(`rediss://:tls-pass@127.0.0.1:${tlsPort}`, { ca: tlsCa! }), /not reachable/);
  const ok = await openRedisKv(`rediss://:tls-pass@localhost:${tlsPort}`, { ca: tlsCa! });
  await ok.close?.();
});

const mongoUrl = process.env.TEST_MONGODB_URI ?? "";
conformance("mongodb", () => openStore({ STORE_URL: mongoUrl, STORE_DB: "kit_store_test" }), { durable: true, skip: mongoUrl ? false : "no TEST_MONGODB_URI" });

/**
 * A stand-in for the `mongodb` package: one collection in memory that answers the three operations this store sends
 * the way MongoDB's manual says the server does (a filter on `_id` and `e`, an upsert, error 11000 for a second
 * document with the same `_id`). It checks what this store asks for; it does not show that a real MongoDB agrees.
 * Only the suite above does that, with TEST_MONGODB_URI.
 */
function standInMongo(): MongoDriver & { docs: Map<string, { _id: string; v: string; e: Date | null }>; indexes: unknown[] } {
  const docs = new Map<string, { _id: string; v: string; e: Date | null }>();
  const indexes: unknown[] = [];
  type F = { _id: string; e?: { $lte?: Date }; $or?: [{ e: null }, { e: { $gt: Date } }] };
  const matches = (d: { e: Date | null }, f: F) => {
    if (f.e?.$lte !== undefined && !(d.e !== null && d.e <= f.e.$lte)) return false;
    if (f.$or && !(d.e === null || d.e > f.$or[1].e.$gt)) return false;
    return true;
  };
  const collection = {
    async findOne(f: F) {
      const d = docs.get(f._id);
      return d && matches(d, f) ? { ...d } : null;
    },
    async updateOne(f: F, update: { $set: { v: string; e: Date | null } }, options?: { upsert?: boolean }) {
      await Promise.resolve();
      const d = docs.get(f._id);
      if (d && matches(d, f)) {
        Object.assign(d, update.$set);
        return { matchedCount: 1, upsertedCount: 0 };
      }
      if (!options?.upsert) return { matchedCount: 0, upsertedCount: 0 };
      if (d) throw Object.assign(new Error("E11000 duplicate key error"), { code: 11000 });
      docs.set(f._id, { _id: f._id, ...update.$set });
      return { matchedCount: 0, upsertedCount: 1 };
    },
    async deleteOne(f: F) {
      docs.delete(f._id);
    },
    async createIndex(keys: unknown, options: unknown) {
      indexes.push([keys, options]);
      return "e_1";
    },
  };
  class MongoClient {
    async connect() {}
    db() {
      return { collection: () => collection };
    }
    async close() {}
  }
  return { MongoClient: MongoClient as never, docs, indexes };
}

const standIn = standInMongo();
conformance("mongodb's requests, against a stand-in for the driver", () => openMongoKv("mongodb://stand-in/x", { driver: standIn }), { durable: true });

test("the MongoDB store asks MongoDB to delete what has ended, and says so when the driver is not installed", async () => {
  assert.deepEqual(standIn.indexes[0], [{ e: 1 }, { expireAfterSeconds: 0 }]);
  let hasDriver = true;
  try {
    const name = "mongodb";
    await import(name);
  } catch {
    hasDriver = false;
  }
  if (!hasDriver) await assert.rejects(openStore({ STORE_URL: "mongodb://127.0.0.1:1/x" }), /npm install mongodb/);
});

describe("redis, beyond the common behaviour", { skip: !hasRedis || Boolean(process.env.TEST_REDIS_URL) }, () => {
  test("a password in the address is used, and a wrong one is refused without repeating it", async () => {
    const port = await freePort();
    await startRedis(port, "s3cret-pass");
    const good = await openStore({ STORE_URL: `redis://:s3cret-pass@127.0.0.1:${port}` });
    await good.set(key("p"), "ok");
    await good.close?.();
    const named = await openStore({ STORE_URL: `redis://default:s3cret-pass@127.0.0.1:${port}` });
    await named.close?.();
    for (const url of [`redis://:wrong-pass@127.0.0.1:${port}`, `redis://127.0.0.1:${port}`]) {
      await assert.rejects(openStore({ STORE_URL: url }), (e: Error) => {
        assert.match(e.message, /password/);
        assert.ok(!e.message.includes("wrong-pass") && !e.message.includes("127.0.0.1"));
        return true;
      });
    }
  });

  test("a store that goes away fails the calls made meanwhile, and works again when it is back", async () => {
    const port = await freePort();
    const first = await startRedis(port);
    const s = await openStore({ STORE_URL: `redis://127.0.0.1:${port}` });
    await s.set("k", "before");
    first.kill("SIGKILL");
    await new Promise((r) => first.once("exit", r));
    await assert.rejects(s.get("k"), /store/);
    await assert.rejects(s.add("k", "x", 1000), /store/);
    await startRedis(port);
    await wait(1100);
    assert.equal(await s.get("k"), null, "a new, empty Redis");
    assert.equal(await s.add("k", "after", 1000), true);
    await s.close?.();
    await assert.rejects(s.get("k"), /closed/);
  });

  test("nothing listening: a start fails with a message that names no address", async () => {
    const port = await freePort();
    await assert.rejects(openStore({ STORE_URL: `redis://user:pw@127.0.0.1:${port}` }), (e: Error) => !e.message.includes("pw") && /not reachable/.test(e.message));
  });
});

test("the Redis answers this store reads", () => {
  const r = (text: string) => parseReply(Buffer.from(text));
  assert.deepEqual(r("+OK\r\n"), { value: "OK", next: 5 });
  assert.deepEqual(r(":42\r\n"), { value: 42, next: 5 });
  assert.deepEqual(r("$5\r\nhello\r\n"), { value: "hello", next: 11 });
  assert.deepEqual(r("$0\r\n\r\n"), { value: "", next: 6 });
  assert.deepEqual(r("$-1\r\n"), { value: null, next: 5 });
  assert.deepEqual(r("$6\r\nhéllo\r\n"), { value: "héllo", next: 12 });
  assert.deepEqual(r("*2\r\n$1\r\na\r\n:1\r\n+next"), { value: ["a", 1], next: 15 });
  assert.ok(r("-ERR unknown command\r\n")!.value instanceof Error);
  for (const partial of ["+O", "$5\r\nhel", "$5\r\nhello", "*2\r\n$1\r\na\r\n", ""]) assert.equal(r(partial), null, JSON.stringify(partial));
  assert.throws(() => r("?what\r\n"));
  // A length that is no whole number is refused: read as it stands, it would never move on.
  for (const odd of ["$abc\r\n", "$1.5\r\nx\r\n", "*x\r\n", ":1e3\r\n", "$\r\n", "$99999999999999999999\r\n"]) assert.throws(() => r(odd), /not understood/, JSON.stringify(odd));
});

test("a server that answers nonsense ends the connection instead of holding the adapter", async () => {
  const port = await freePort();
  const server = createServer((socket) => {
    socket.on("data", () => socket.write("$abc\r\n"));
    socket.on("error", () => undefined);
  });
  await new Promise<void>((ok) => server.listen(port, "127.0.0.1", ok));
  try {
    await assert.rejects(openRedisKv(`redis://127.0.0.1:${port}`), /not understood/);
  } finally {
    await new Promise((ok) => server.close(ok));
  }
});

test("STORE_URL chooses the store; an address it does not know is refused without being repeated", async () => {
  assert.equal((await openStore({})).kind, "memory");
  assert.equal((await openStore({ STORE_URL: "memory:" })).kind, "memory");
  const file = await openStore({ STORE_URL: `file://${join(dir, "abs.db")}` });
  assert.equal(file.kind, "file");
  await file.close?.();
  await assert.rejects(openStore({ STORE_URL: "postgres://user:hunter2@db.example/x" }), (e: Error) => !e.message.includes("hunter2") && /file:, redis:\/\//.test(e.message));
  await assert.rejects(openStore({ STORE_URL: "file:" }), /needs a path/);
  // An adapter deployed before the kit named its database MONGODB_URI: it is still read.
  await assert.rejects(openStore({ MONGODB_URI: "mongodb://user:hunter2@127.0.0.1:1/x" }), (e: Error) => !e.message.includes("hunter2"));
});

test("two deployments can share one store under different prefixes", async () => {
  const url = `file:${join(dir, "shared.db")}`;
  const a = await openStore({ STORE_URL: url, STORE_PREFIX: "prod:" });
  const b = await openStore({ STORE_URL: url, STORE_PREFIX: "staging:" });
  const c = await openStore({ STORE_URL: url });
  await a.set("k", "prod");
  assert.equal(await b.get("k"), null);
  assert.equal(await c.get("k"), null);
  assert.equal(await c.get("prod:k"), null, "the default prefix is not empty");
  await Promise.all([a.close?.(), b.close?.(), c.close?.()]);
});

test("the memory store never grows past its limit: what ends soonest makes room", async () => {
  let now = 0;
  const kv = new MemoryKv(() => now, 100);
  for (let i = 0; i < 1000; i++) await kv.add(`jti:${i}`, "1", 60_000 + i);
  assert.ok(kv.size <= 100, `holds ${kv.size}`);
  assert.equal(await kv.get("jti:999"), "1", "the newest is kept");
  now += 120_000;
  await kv.set("fresh", "1", 1000);
  assert.ok(kv.size <= 2, "expired entries are swept out");
});
