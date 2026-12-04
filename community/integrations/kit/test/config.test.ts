import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { devEnv, devKeys, loadKitConfig, loadPrivateKey, serviceUrl, type Env } from "../src/index.ts";
import { env, newSecret } from "./helpers.ts";

const who = { id: "lodgify", tokenPrefix: "ldg" };
const load = (over: Env) => loadKitConfig(env(over), who);
const dirs: string[] = [];
const tmp = () => {
  const d = mkdtempSync(join(tmpdir(), "kit-dev-"));
  dirs.push(d);
  return d;
};
after(() => dirs.forEach((d) => rmSync(d, { recursive: true, force: true })));

test("a start with a variable missing says which, and how to try the adapter with none", () => {
  for (const name of ["ADAPTER_BASE_URL", "ADAPTER_SIGNING_KEY", "CONNECTION_SECRET_KEY"]) {
    assert.throws(() => load({ [name]: "" }), (e: Error) => e.message.startsWith(`${name} is not set`) && e.message.includes("npm run dev"));
  }
});

test("the address must be https, or http on localhost, with nothing after its path", () => {
  assert.equal(load({ ADAPTER_BASE_URL: "https://stays.example/lodgify/" }).baseUrl.toString(), "https://stays.example/lodgify");
  assert.equal(load({ ADAPTER_BASE_URL: "http://127.0.0.1:8787" }).local, true);
  assert.equal(load({ ADAPTER_BASE_URL: "http://localhost:8787" }).local, true);
  assert.equal(load({ ADAPTER_BASE_URL: "https://stays.example" }).local, false);
  for (const bad of ["http://stays.example", "ftp://stays.example", "https://user:pw@stays.example", "https://stays.example/?x=1", "https://stays.example/#a", "stays.example"]) assert.throws(() => load({ ADAPTER_BASE_URL: bad }), /ADAPTER_BASE_URL/);
});

test("keys: wrong ones are refused by name, never repeated in the message", () => {
  assert.throws(() => load({ CONNECTION_SECRET_KEY: "dG9vIHNob3J0" }), /CONNECTION_SECRET_KEY must be 32 bytes/);
  assert.throws(() => load({ CONNECTION_SECRET_KEY_PREVIOUS: `${newSecret()} short` }), /CONNECTION_SECRET_KEY_PREVIOUS must be 32 bytes/);
  assert.equal(load({ CONNECTION_SECRET_KEY_PREVIOUS: `${newSecret()}, ${newSecret()}` }).secretKeys.length, 3);
  assert.throws(() => load({ ADAPTER_SIGNING_KEY: "not-a-key-but-secret-looking" }), (e: Error) => /ADAPTER_SIGNING_KEY is not/.test(e.message) && !e.message.includes("secret-looking"));
  // The three forms a signing key may be given in.
  const cfg = load({});
  const jwk = JSON.stringify(cfg.signingKey.export({ format: "jwk" }));
  const pem = cfg.signingKey.export({ format: "pem", type: "pkcs8" }).toString();
  for (const form of [jwk, pem, pem.replace(/\n/g, "\\n")]) assert.equal(load({ ADAPTER_SIGNING_KEY: form }).publicKey.kid?.length, 43);
  assert.equal(load({ ADAPTER_SIGNING_KEY: jwk }).publicKey.x, cfg.publicKey.x);
  assert.equal(load({ ADAPTER_KEY_ID: "2027-03" }).publicKey.kid, "2027-03");
  assert.throws(() => loadPrivateKey(JSON.stringify({ kty: "EC", crv: "P-256", d: "x", x: "y", y: "z" })), /not a PKCS8 key|Ed25519/);
});

test("test signatures are for a developer's machine: refused elsewhere unless forced", () => {
  assert.equal(load({ ADAPTER_BASE_URL: "http://127.0.0.1:8787", ADAPTER_TEST_MODE: "on" }).testMode, true);
  assert.equal(load({}).testMode, false);
  assert.throws(() => load({ ADAPTER_TEST_MODE: "on" }), /refused unless ADAPTER_BASE_URL is on localhost/);
  assert.throws(() => load({ ADAPTER_BASE_URL: "http://127.0.0.1:8787", ADAPTER_TEST_MODE: "on", NODE_ENV: "production" }), /refused/);
  assert.equal(load({ ADAPTER_TEST_MODE: "on", ADAPTER_TEST_MODE_FORCE: "on" }).testMode, true);
});

test("a switch that is misspelled stops the start instead of switching a check off", () => {
  assert.equal(load({}).requireSignedReads, true, "BizPlug's signature is required on every call unless switched off");
  assert.equal(load({ ADAPTER_BASE_URL: "http://127.0.0.1:8787" }).requireSignedReads, true);
  assert.equal(load({ REQUIRE_SIGNED_READS: "off" }).requireSignedReads, false);
  assert.equal(load({ REQUIRE_SIGNED_READS: "FALSE" }).requireSignedReads, false);
  assert.throws(() => load({ REQUIRE_SIGNED_READS: "of" }), /REQUIRE_SIGNED_READS must be on or off/);
  assert.throws(() => load({ ADAPTER_TEST_MODE: "onn" }), /ADAPTER_TEST_MODE must be on or off/);
});

test("the listing id, BizPlug's key set and other addresses are checked at the start", () => {
  assert.equal(load({}).listingId, "lodgify");
  assert.equal(load({}).name, "bizplug-lodgify");
  assert.equal(load({ LISTING_ID: "acme-lodgify" }).listingId, "acme-lodgify");
  for (const bad of ["A", "ab", "Has-Capital", "-lead", "trail-", "x".repeat(41), "with space"]) assert.throws(() => load({ LISTING_ID: bad }), /LISTING_ID/);
  assert.throws(() => load({ BIZPLUG_KEYS_JSON: "{" }), /BIZPLUG_KEYS_JSON must be a key set/);
  assert.throws(() => load({ BIZPLUG_KEYS_JSON: '{"keys":[]}' }), /BIZPLUG_KEYS_JSON must be a key set/);
  assert.throws(() => load({ BIZPLUG_KEYS_URL: "http://keys.example/set.json" }), /BIZPLUG_KEYS_URL must be https/);
  assert.equal(load({ BIZPLUG_ISSUER: "https://staging.bizplug.example/" }).bizplugIssuer, "https://staging.bizplug.example");
  assert.equal(serviceUrl("https://api.example/v2/", "API", false), "https://api.example/v2");
  assert.equal(serviceUrl("http://127.0.0.1:9000", "API", true), "http://127.0.0.1:9000");
  assert.throws(() => serviceUrl("http://127.0.0.1:9000", "API", false), /API must be https/, "a business's key never travels over plain http from a server");
  assert.throws(() => serviceUrl("https://u:p@api.example", "API", false), /must not carry a user name/);
  assert.throws(() => serviceUrl("nonsense", "API", false), /API is not an address/);
});

test("development mode: everything is filled in, kept in .dev, and stays the same on the next run", () => {
  const dir = tmp();
  const first = devEnv({}, 8787, dir);
  assert.equal(first.ADAPTER_BASE_URL, "http://127.0.0.1:8787");
  assert.equal(first.ADAPTER_TEST_MODE, "on");
  const cfg = loadKitConfig(first, who);
  assert.equal(cfg.local, true);
  assert.equal(cfg.testMode, true);
  assert.equal(cfg.bizplugKeys?.keys[0].kid, "bizplug-dev");
  assert.equal(readFileSync(join(dir, ".dev", ".gitignore"), "utf8"), "*\n", "the folder ignores itself: the keys cannot be committed by accident");
  assert.equal(statSync(join(dir, ".dev", "keys.json")).mode & 0o077, 0, "readable by its owner only");
  const again = devEnv({}, 8787, dir);
  assert.equal(again.ADAPTER_SIGNING_KEY, first.ADAPTER_SIGNING_KEY);
  assert.equal(again.CONNECTION_SECRET_KEY, first.CONNECTION_SECRET_KEY, "yesterday's connection still opens today");
  assert.equal(again.BIZPLUG_KEYS_JSON, first.BIZPLUG_KEYS_JSON);
  // The key that stands in for BizPlug's is the one play.ts signs with.
  const keys = devKeys(dir);
  assert.equal(loadPrivateKey(keys.BIZPLUG_DEV_SIGNING_KEY).asymmetricKeyType, "ed25519");
  assert.notEqual(devEnv({}, 8787, tmp()).CONNECTION_SECRET_KEY, first.CONNECTION_SECRET_KEY, "another folder, other keys");
});

test("development mode keeps what the developer set, and is refused where it does not belong", () => {
  const dir = tmp();
  const own = devEnv({ ADAPTER_BASE_URL: "http://localhost:9000/x", CONNECTION_SECRET_KEY: "mine", BIZPLUG_KEYS_URL: "https://staging.example/keys.json", ADAPTER_TEST_MODE: "off", STORE_URL: "file:./x.db" }, 8787, dir);
  assert.equal(own.ADAPTER_BASE_URL, "http://localhost:9000/x");
  assert.equal(own.CONNECTION_SECRET_KEY, "mine");
  assert.equal(own.BIZPLUG_KEYS_JSON, undefined, "their own BizPlug key set is used, not the development key");
  assert.equal(own.ADAPTER_TEST_MODE, "off");
  assert.equal(own.STORE_URL, "file:./x.db");
  const fresh = tmp();
  assert.throws(() => devEnv({ NODE_ENV: "production" }, 8787, fresh), /refused when NODE_ENV is production/);
  assert.throws(() => devEnv({ ADAPTER_BASE_URL: "https://stays.example" }, 8787, fresh), /localhost only/);
  assert.ok(!existsSync(join(fresh, ".dev")), "a refused start makes no keys");
});
