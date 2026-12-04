import assert from "node:assert/strict";
import { test } from "node:test";
import { AdapterError, createKit, loadKitConfig, MemoryKv, payloadOf, signJws, type Conn } from "../src/index.ts";
import { clock, config, env, strangerKey } from "./helpers.ts";

type C = { apiKey: string; ids: number[] };
const req = (token?: string) => new Request("http://localhost/v1/status", { headers: token ? { authorization: `Bearer ${token}` } : {} });
const refused = (code: string) => (e: unknown) => e instanceof AdapterError && e.code === code;

function make(over: Record<string, string> = {}, id = "kit-test") {
  const time = clock();
  const store = new MemoryKv(time.now);
  const cfg = config(over, id);
  return { kit: createKit<C>(cfg, { store, now: time.now }), cfg, store, time };
}
const conn = (kit: ReturnType<typeof make>["kit"], over: Partial<C> = {}): Conn<C> => ({ id: kit.tokens.newId(), apiKey: "lodgify-key-good", ids: [501, 502], ...over });

test("a connection token carries its connection, and the adapter keeps nothing", async () => {
  const { kit, store } = make();
  const c = conn(kit);
  const token = kit.tokens.issue(c);
  assert.match(token, /^tst_[A-Za-z0-9_-]+$/);
  assert.ok(token.length < 200);
  assert.ok(!token.includes("lodgify-key-good") && !Buffer.from(token.slice(4), "base64url").toString("latin1").includes("lodgify-key-good"), "the key is not readable in the token");
  assert.deepEqual(kit.tokens.open(token), c);
  assert.deepEqual(await kit.connection(req(token)), c);
  assert.equal(store.size, 0, "issuing and opening a token write nothing");
});

test("a token opens only for the adapter and the secret key that made it", async () => {
  const shared = env();
  const a = createKit<C>(loadKitConfig(shared, { id: "lodgify", tokenPrefix: "ldg" }));
  const b = createKit<C>(loadKitConfig(shared, { id: "guesty", tokenPrefix: "ldg" }));
  const token = a.tokens.issue(conn(a as never));
  assert.ok(a.tokens.open(token));
  assert.equal(b.tokens.open(token), null, "another adapter in the same process, with the same secret key");
  assert.equal(createKit<C>(loadKitConfig(env(), { id: "lodgify", tokenPrefix: "ldg" })).tokens.open(token), null, "another secret key");
  assert.equal(a.tokens.open(`gst_${token.slice(4)}`), null, "another prefix");
  for (const t of ["", "ldg_", "ldg_AAAA", token.slice(0, -2), `${token}AA`, `ldg_${"A".repeat(3000)}`]) assert.equal(a.tokens.open(t), null);
  await assert.rejects(a.connection(req()), refused("unauthorized"));
  await assert.rejects(a.connection(req("Bearer")), refused("unauthorized"));
  await assert.rejects(b.connection(req(token)), refused("unauthorized"));
});

test("a connection that does not fit in 2,048 characters is refused when it is made, not later", () => {
  const { kit } = make();
  const fits = kit.tokens.issue(conn(kit, { ids: Array.from({ length: 50 }, (_, i) => 100000 + i) }));
  assert.ok(fits.length <= 2048);
  assert.throws(() => kit.tokens.issue(conn(kit, { apiKey: Array.from({ length: 400 }, () => Math.random().toString(36).slice(2)).join("") })), refused("invalid_request"));
});

test("a secret key that changed: tokens made before still open while the old key is in the ring", () => {
  const first = env();
  const before = createKit<C>(loadKitConfig(first, { id: "a-b", tokenPrefix: "tst" }));
  const token = before.tokens.issue(conn(before as never));
  const next = env({ ADAPTER_SIGNING_KEY: first.ADAPTER_SIGNING_KEY! });
  const ring = createKit<C>(loadKitConfig({ ...next, CONNECTION_SECRET_KEY_PREVIOUS: first.CONNECTION_SECRET_KEY }, { id: "a-b", tokenPrefix: "tst" }));
  assert.ok(ring.tokens.open(token));
  assert.equal(before.tokens.open(ring.tokens.issue(conn(ring as never))), null, "new tokens use the new key");
  assert.equal(createKit<C>(loadKitConfig(next, { id: "a-b", tokenPrefix: "tst" })).tokens.open(token), null, "without the old key, its tokens are over");
});

test("disconnecting ends a token on every instance that shares the store", async () => {
  const shared = env();
  const time = clock();
  const store = new MemoryKv(time.now);
  const cfg = loadKitConfig(shared, { id: "kit-test", tokenPrefix: "tst" });
  const one = createKit<C>(cfg, { store, now: time.now });
  const two = createKit<C>(cfg, { store, now: time.now });
  const c = conn(one);
  const token = one.tokens.issue(c);
  await two.connection(req(token));
  await one.revoke(c.id);
  await assert.rejects(one.connection(req(token)), refused("unauthorized"));
  // The other instance looked a moment ago and trusts that for a minute.
  await two.connection(req(token));
  assert.equal(await two.revoked(c.id), false);
  // Asked afresh, it reads the store: for the step that must not act for a connection that has just ended.
  const three = createKit<C>(cfg, { store, now: time.now });
  const other = conn(three);
  assert.equal(await three.revoked(other.id, { fresh: true }), false);
  await one.revoke(other.id);
  assert.equal(await three.revoked(other.id), false, "from a minute's memory");
  assert.equal(await three.revoked(other.id, { fresh: true }), true);
  assert.equal(await three.revoked(other.id), true, "and what it learned is remembered");
  time.advance(61_000);
  await assert.rejects(two.connection(req(token)), refused("unauthorized"));
  await assert.rejects(two.connection(req(token)), refused("unauthorized"));
  // An instance that starts later asks the store at once.
  await assert.rejects(createKit<C>(cfg, { store, now: time.now }).connection(req(token)), refused("unauthorized"));
});

test("a working connection asks the store about disconnection once a minute, not on every call", async () => {
  const time = clock();
  let gets = 0;
  const inner = new MemoryKv(time.now);
  const store = { ...inner, durable: false, kind: "memory", get: (k: string) => (gets++, inner.get(k)), set: inner.set.bind(inner), add: inner.add.bind(inner), delete: inner.delete.bind(inner) };
  const kit = createKit<C>(config(), { store, now: time.now });
  const token = kit.tokens.issue(conn(kit as never));
  for (let i = 0; i < 50; i++) await kit.connection(req(token));
  assert.equal(gets, 1);
  time.advance(61_000);
  await kit.connection(req(token));
  assert.equal(gets, 2);
});

test("an offer id carries its connection and what the adapter kept; only that connection can book it", () => {
  const { kit, cfg } = make();
  const mine = conn(kit);
  const yours = conn(kit);
  const offer = { offer_id: kit.offers.id(mine, { quoteId: "q-1", ratePlan: "rp-9" }), valid_until: "2027-03-01T12:10:00Z", availability: { available: true }, request: { unit: "u1", check_in: "2027-04-12", check_out: "2027-04-15", adults: 2, children: 0 } };
  const signed = kit.offers.sign(offer);
  assert.equal(signed.kind, "signed_verified_stay_offer");
  assert.deepEqual(payloadOf(signed.signature.jws), offer);
  const read = kit.offers.read<{ quoteId: string }>(mine, signed.signature.jws);
  assert.deepEqual(read.offer, offer);
  assert.equal(read.kept.quoteId, "q-1");
  assert.match(read.key, /^[A-Za-z0-9_-]{22}$/);
  assert.equal(kit.offers.read(mine, signed.signature.jws).key, read.key, "the same offer always has the same key");
  assert.ok(!offer.offer_id.includes("q-1"));
  assert.equal(kit.offers.validUntil(offer), Date.parse("2027-03-01T12:10:00Z"));
  assert.ok(kit.offers.sameStay(offer, { unit: "u1", check_in: "2027-04-12", check_out: "2027-04-15", adults: 2, children: 0 }));
  assert.ok(!kit.offers.sameStay(offer, { unit: "u1", check_in: "2027-04-12", check_out: "2027-04-16", adults: 2, children: 0 }));
  assert.ok(!kit.offers.sameStay(offer, { unit: "u2", check_in: "2027-04-12", check_out: "2027-04-15", adults: 2, children: 0 }));

  assert.throws(() => kit.offers.read(yours, signed.signature.jws), /not a quote for this connection/);
  // Somebody else's signature over the same offer, and an offer id this adapter did not make.
  assert.throws(() => kit.offers.read(mine, signJws(offer, strangerKey, cfg.publicKey.kid!)), /not a quote this adapter signed/);
  assert.throws(() => kit.offers.read(mine, kit.offers.sign({ ...offer, offer_id: "made-up" }).signature.jws), /not a quote this adapter signed/);
  for (const bad of [undefined, 7, "", "a.b.c", `${signed.signature.jws}x`]) assert.throws(() => kit.offers.read(mine, bad), refused("invalid_request"));
  // An offer that signs "not available", or says nothing about it, is never booked, whatever else it carries.
  for (const availability of [{ available: false, reason: "dates_unavailable" }, { available: "true" }, {}, undefined])
    assert.throws(() => kit.offers.read(mine, kit.offers.sign({ ...offer, availability }).signature.jws), /not a quote that can be booked/);
});

test("an offer's fixed part is drafted as stay/1 asks: this adapter's host, this listing, ten minutes, the stay asked", () => {
  const { kit, cfg, time } = make();
  const c = conn(kit);
  const stay = kit.read.stay({ unit: "u1", check_in: "2027-04-12", check_out: "2027-04-15", adults: 2, children: 1 });
  const draft = kit.offers.draft(c, stay, { keep: { quoteId: "q-7" } });
  const { offer_id, ...rest } = draft;
  assert.deepEqual(rest, {
    kind: "verified_stay_offer",
    protocol_version: "0.1",
    canonical_domain: "adapter.example",
    node_id: cfg.listingId,
    generated_at: "2027-03-01T12:00:00Z",
    valid_until: "2027-03-01T12:10:00Z",
    request: { check_in: "2027-04-12", check_out: "2027-04-15", guests: 3, unit: "u1", adults: 2, children: 1 },
    agent_permission: { may_quote_as_official_direct_offer: true },
  });
  // The draft, once the adapter says the stay is available, is an offer the same connection can book.
  const read = kit.offers.read<{ quoteId: string }>(c, kit.offers.sign({ ...draft, availability: { available: true } }).signature.jws);
  assert.equal(read.kept.quoteId, "q-7");
  assert.ok(kit.offers.sameStay(read.offer, stay));
  assert.notEqual(kit.offers.draft(c, stay).offer_id, offer_id, "every quote has its own id");
  // Never longer than the contract's fifteen minutes, whatever is asked; never an offer that has already ended.
  assert.equal(kit.offers.draft(c, stay, { validMs: 3600_000 }).valid_until, "2027-03-01T12:15:00Z");
  assert.equal(kit.offers.draft(c, stay, { validMs: 5 * 60_000 }).valid_until, "2027-03-01T12:05:00Z");
  assert.equal(kit.offers.draft(c, stay, { validMs: 0 }).valid_until, "2027-03-01T12:00:01Z");
  time.advance(90_000);
  assert.equal(kit.offers.draft(c, stay).generated_at, "2027-03-01T12:01:30Z");
});

test("what BizPlug asks is read with the adapter's own clock", () => {
  const { kit, time } = make();
  const body = { unit: "u1", check_in: "2027-03-01", check_out: "2027-03-03", adults: 2, children: 0 };
  assert.equal(kit.read.stay(body).nights, 2);
  time.advance(3 * 86_400_000);
  assert.throws(() => kit.read.stay(body), refused("invalid_request"));
  assert.equal(kit.read.calendar(new URL("https://adapter.example/v1/calendar?unit=u1&from=2027-04-01&to=2027-04-03")).dates.length, 3);
  assert.equal(kit.read.guest({ guest: { name: "Ana Silva", email: "ana@example.com" } }).name, "Ana Silva");
});

test("a booking link carries its own target, connection and end; nobody else can make one", () => {
  const { kit, time } = make();
  const c = conn(kit);
  const link = kit.links.mint(c, "https://casa.example/book?unit=501-901&in=2027-04-12", time.now() + 3600_000);
  assert.ok(link.startsWith("https://adapter.example/go/"));
  const id = link.slice("https://adapter.example/go/".length);
  assert.match(id, /^[A-Za-z0-9_-]{40,}$/);
  assert.ok(!link.includes("casa.example"), "where it leads is not readable in the link");
  assert.deepEqual(kit.links.open(id), { target: "https://casa.example/book?unit=501-901&in=2027-04-12", connectionId: c.id });
  time.advance(3600_000);
  assert.equal(kit.links.open(id), null, "its time is up");
  assert.equal(make().kit.links.open(id), null, "another deployment's key");
  assert.equal(kit.links.open(kit.tokens.issue(c).slice(4)), null, "a connection token is not a link");
  assert.equal(kit.links.open("A".repeat(60)), null);
});

test("a booking id is readable only by its own connection, is the same for the same booking, and fits in 128 characters", () => {
  const { kit } = make();
  const mine = conn(kit);
  const yours = conn(kit);
  const id = kit.refs.mint(mine, "hold", ["64f0a1b2c3d4e5f601234567", 72000, "EUR"]);
  assert.match(id, /^[A-Za-z0-9_-]{23,128}$/);
  assert.equal(kit.refs.mint(mine, "hold", ["64f0a1b2c3d4e5f601234567", 72000, "EUR"]), id);
  assert.deepEqual(kit.refs.open(mine, "hold", id), ["64f0a1b2c3d4e5f601234567", "72000", "EUR"]);
  assert.equal(kit.refs.open(yours, "hold", id), null, "another business's connection");
  assert.equal(kit.refs.open(mine, "request", id), null, "another kind of booking");
  assert.equal(make().kit.refs.open(mine, "hold", id), null, "another deployment");
  const forged = Buffer.from(id, "base64url");
  forged[3] ^= 1;
  assert.equal(kit.refs.open(mine, "hold", forged.toString("base64url")), null);
  for (const bad of ["", "abc", "x".repeat(129), "has space"]) assert.equal(kit.refs.open(mine, "hold", bad), null);
  assert.throws(() => kit.refs.mint(mine, "hold", ["x".repeat(120)]), /128/);
  assert.throws(() => kit.refs.mint(mine, "hold", ["a\u001fb"]));
});

test("a secret the adapter must remember is sealed for its own key in the store", async () => {
  const { kit, store } = make();
  await kit.secrets.set("token:c1", "guesty-access-token", 60_000);
  assert.equal(await kit.secrets.get("token:c1"), "guesty-access-token");
  const raw = await store.get("kit-test:token:c1");
  assert.ok(raw && !raw.includes("guesty-access-token"));
  // Moved under another connection's key, it does not open.
  await store.set("kit-test:token:c2", raw!);
  assert.equal(await kit.secrets.get("token:c2"), null);
  assert.equal(await kit.secrets.get("token:none"), null);
});

test("a name for what belongs to a secret: the same on every instance, and nothing to test a guess against", async () => {
  const shared = env();
  const a = createKit<C>(loadKitConfig({ ...shared, ADAPTER_BASE_URL: "https://one.example" }, { id: "kit-test", tokenPrefix: "tst" }), {});
  const b = createKit<C>(loadKitConfig({ ...shared, ADAPTER_BASE_URL: "https://one.example" }, { id: "kit-test", tokenPrefix: "tst" }), {});
  const name = a.secrets.name("client-id-1", "client-secret-1");
  // Short, plain, and the same wherever the two keys are the same.
  assert.match(name, /^[A-Za-z0-9_-]{22}$/);
  assert.equal(b.secrets.name("client-id-1", "client-secret-1"), name);
  // Another secret, another id, or the same text cut elsewhere: another name.
  assert.notEqual(a.secrets.name("client-id-1", "client-secret-2"), name);
  assert.notEqual(a.secrets.name("client-id-2", "client-secret-1"), name);
  assert.notEqual(a.secrets.name("client-id-1c", "lient-secret-1"), name);
  assert.notEqual(a.secrets.name("client-id-1client-secret-1"), name);
  // Keyed: another deployment, and another adapter on the same keys, name the same secret differently, so a name
  // in a copy of the store cannot be made by anyone who only guesses the secret.
  const elsewhere = createKit<C>(loadKitConfig({ ...env(), ADAPTER_BASE_URL: "https://one.example" }, { id: "kit-test", tokenPrefix: "tst" }), {});
  const other = createKit<C>(loadKitConfig({ ...shared, ADAPTER_BASE_URL: "https://one.example" }, { id: "kit-other", tokenPrefix: "oth" }), {});
  assert.notEqual(elsewhere.secrets.name("client-id-1", "client-secret-1"), name);
  assert.notEqual(other.secrets.name("client-id-1", "client-secret-1"), name);
  assert.ok(!name.includes("client") && !Buffer.from(name, "base64url").toString("latin1").includes("secret"));
});

test("two adapters on one store never read each other's entries", async () => {
  const shared = env();
  const store = new MemoryKv();
  const a = createKit<C>(loadKitConfig(shared, { id: "lodgify", tokenPrefix: "ldg" }), { store });
  const b = createKit<C>(loadKitConfig(shared, { id: "guesty", tokenPrefix: "gst" }), { store });
  await a.store.set("k", "from a");
  assert.equal(await b.store.get("k"), null);
  assert.ok(await b.store.add("k", "from b", 1000));
  assert.equal(await a.store.get("k"), "from a");
});
