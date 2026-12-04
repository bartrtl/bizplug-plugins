import assert from "node:assert/strict";
import { test } from "node:test";
import { AdapterError, createCaller, KEYS_MAX_AGE_MS, MemoryKv, SignatureVerifier, type FetchLike } from "../src/index.ts";
import { BASE, bizplugKey, clock, config, strangerKey } from "./helpers.ts";

const URL_ = new URL(`${BASE}/v1/book`);
const BODY = '{"method":"host_confirms"}';

/** A verifier that reads BizPlug's key set from a stand-in for bizplug.ai, and a caller that signs with BizPlug's key. */
function make(over: Record<string, string> = {}, served: () => Response = () => Response.json(createCaller({ baseUrl: BASE, listing: "kit-test", key: bizplugKey, kid: "bizplug-test" }).jwks)) {
  const time = clock();
  const fetches: string[] = [];
  let answer = served;
  const fetchKeys: FetchLike = async (url) => {
    fetches.push(url);
    return answer();
  };
  const cfg = config({ BIZPLUG_KEYS_JSON: "", ...over });
  const verifier = new SignatureVerifier(cfg, fetchKeys, new MemoryKv(time.now), time.now);
  const bizplug = createCaller({ baseUrl: BASE, listing: "kit-test", key: bizplugKey, kid: "bizplug-test", now: time.now });
  const check = (sig: string | null, method = "POST", url = URL_, body = BODY) => verifier.verify(method, url, sig, Buffer.from(body));
  return { verifier, bizplug, time, fetches, check, cfg, serve: (f: () => Response) => (answer = f) };
}
const refused = (why: RegExp | string, status = 401) => (e: unknown) => {
  assert.ok(e instanceof AdapterError, "an adapter error");
  assert.equal(e.status, status);
  assert.match(e.message, typeof why === "string" ? new RegExp(why) : why);
  return true;
};

test("BizPlug's signature for exactly this request is accepted, once", async () => {
  const { bizplug, check, fetches } = make();
  const sig = bizplug.signature("POST", "/v1/book", BODY);
  await check(sig);
  await assert.rejects(check(sig), refused("replayed"));
  await check(bizplug.signature("POST", "/v1/book", BODY));
  assert.deepEqual(fetches, ["https://www.bizplug.ai/.well-known/bizplug-keys.json"], "the key set is read once");
});

test("a signature for anything else is refused, and the answer says which part", async () => {
  const { bizplug, check, time } = make();
  const s = (over: Record<string, unknown> = {}, as = {}) => bizplug.signature("POST", "/v1/book", BODY, over, as);
  const iat = Math.floor(time.now() / 1000);
  await assert.rejects(check(null), refused("missing"));
  await assert.rejects(check("test"), refused("test signatures are off"));
  await assert.rejects(check("not-a-jws"), refused("malformed_jws"));
  await assert.rejects(check(s({}, { key: strangerKey })), refused("bad_signature"));
  await assert.rejects(check(s({}, { typ: "bizplug-connect+jwt" })), refused("typ"));
  await assert.rejects(check(s({ iss: "https://bizplug.example" })), refused("iss"));
  await assert.rejects(check(s({ aud: "https://other.example" })), refused("aud"));
  await assert.rejects(check(s({ listing: "guesty" })), refused("listing"));
  await assert.rejects(check(s({ htm: "GET" })), refused("htm"));
  await assert.rejects(check(s({ htu: `${BASE}/v1/book/abc` })), refused("htu"));
  await assert.rejects(check(s(), "POST", URL_, '{"method":"partner_link"}'), refused("body_sha256"));
  await assert.rejects(check(s(), "POST", new URL(`${BASE}/v1/book?x=1`)), refused("htu"));
  await assert.rejects(check(s({ exp: iat - 1 })), refused("expired"));
  await assert.rejects(check(s({ iat: iat + 600, exp: iat + 660 })), refused("iat"));
  await assert.rejects(check(s({ exp: iat + 3600 })), refused("lifetime"));
  await assert.rejects(check(s({ jti: "short" })), refused("jti"));
  await assert.rejects(check(s({ jti: undefined })), refused("jti"));
  // A closing slash on the listing's base_url, as BizPlug would send it for a listing written that way.
  await check(s({ aud: `${BASE}/` }));
});

test("a signature is refused once it has expired, and a used one is remembered until it could not be used anyway", async () => {
  const { bizplug, check, time } = make();
  const sig = bizplug.signature("POST", "/v1/book", BODY);
  time.advance(61_000);
  await assert.rejects(check(sig), refused("expired"));
  const used = bizplug.signature("POST", "/v1/book", BODY);
  await check(used);
  time.advance(59_000);
  await assert.rejects(check(used), refused("replayed"));
});

test("test signatures are accepted in test mode only", async () => {
  const on = make({ ADAPTER_BASE_URL: "http://127.0.0.1:8787", ADAPTER_TEST_MODE: "on" });
  await on.verifier.verify("POST", new URL("http://127.0.0.1:8787/v1/book"), "test", Buffer.from(BODY));
  await assert.rejects(on.verifier.verify("POST", new URL("http://127.0.0.1:8787/v1/book"), null, Buffer.from(BODY)), refused("send `BizPlug-Signature: test`"));
  await assert.rejects(make().check("test"), refused("test signatures are off"));
});

test("BizPlug's key set: read again for an unknown key, at most once a minute, by one request however many wait", async () => {
  const m = make({}, () => Response.json({ keys: [] }));
  const sig = () => m.bizplug.signature("POST", "/v1/book", BODY);
  await assert.rejects(m.check(sig()), refused("unknown_kid"));
  assert.equal(m.fetches.length, 1);
  // BizPlug publishes the key; the adapter does not ask again within the minute.
  m.serve(() => Response.json(m.bizplug.jwks));
  await assert.rejects(m.check(sig()), refused("unknown_kid"));
  assert.equal(m.fetches.length, 1);
  m.time.advance(61_000);
  await Promise.all([m.check(sig()), m.check(sig()), m.check(sig())]);
  assert.equal(m.fetches.length, 2, "three waiting calls, one request");
  m.time.advance(23 * 3600_000);
  await m.check(sig());
  assert.equal(m.fetches.length, 2, "kept for a day");
  m.time.advance(3600_000);
  await m.check(sig());
  assert.equal(m.fetches.length, 3, "read again when a day old");
});

test("a key set that cannot be read again is used for 72 hours, then signed calls answer 503", async () => {
  const m = make();
  const sig = () => m.bizplug.signature("POST", "/v1/book", BODY);
  await m.check(sig());
  m.serve(() => new Response("down", { status: 500 }));
  m.time.advance(48 * 3600_000);
  await m.check(sig());
  m.time.advance(KEYS_MAX_AGE_MS - 48 * 3600_000 + 1000);
  await assert.rejects(m.check(sig()), refused("key set could not be read", 503));
  // Never fetched at all: 503, not 401, so BizPlug does not tell the business to connect again.
  const never = make({}, () => new Response("down", { status: 500 }));
  await assert.rejects(never.check(never.bizplug.signature("POST", "/v1/book", BODY)), refused("key set could not be read", 503));
});

test("a key set given in the environment is used as it is, and nothing is fetched", async () => {
  const m = make({ BIZPLUG_KEYS_JSON: JSON.stringify(createCaller({ baseUrl: BASE, listing: "x", key: bizplugKey, kid: "bizplug-test" }).jwks) });
  await m.check(m.bizplug.signature("POST", "/v1/book", BODY));
  await assert.rejects(m.check(m.bizplug.signature("POST", "/v1/book", BODY, {}, { key: strangerKey, kid: "someone" })), refused("unknown_kid"));
  assert.equal(m.fetches.length, 0);
});

test("a redirect connection's state: BizPlug's, for this listing, not expired, returning to BizPlug's own site", async () => {
  const m = make();
  const back = "https://www.bizplug.ai/portal/partner-return";
  const ok = await m.verifier.connectState(m.bizplug.state(back), back);
  assert.equal(ok?.expiresAt, m.time.now() + 15 * 60_000);
  assert.equal(await m.verifier.connectState(m.bizplug.state(back), "https://www.bizplug.ai/other"), null, "the return address is the one that was signed");
  assert.equal(await m.verifier.connectState(m.bizplug.state("https://evil.example/back"), "https://evil.example/back"), null, "only BizPlug's own site");
  assert.equal(await m.verifier.connectState(m.bizplug.state(back, { listing: "guesty" }), back), null);
  assert.equal(await m.verifier.connectState(m.bizplug.state(back, {}, { key: strangerKey }), back), null);
  assert.equal(await m.verifier.connectState(m.bizplug.state(back, {}, { typ: "bizplug-request+jwt" }), back), null, "a request signature is not a state");
  assert.equal(await m.verifier.connectState(m.bizplug.signature("GET", "/connect"), back), null);
  assert.equal(await m.verifier.connectState(m.bizplug.state(back, { exp: Math.floor(m.time.now() / 1000) - 1 }), back), null);
  assert.equal(await m.verifier.connectState("", back), null);
});
