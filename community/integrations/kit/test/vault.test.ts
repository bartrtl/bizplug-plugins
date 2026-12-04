import assert from "node:assert/strict";
import { createCipheriv, randomBytes } from "node:crypto";
import { test } from "node:test";
import { deflateRawSync } from "node:zlib";
import { Vault } from "../src/index.ts";

const key = () => randomBytes(32);

test("what is sealed opens again, and only with the same purpose, context and adapter", () => {
  const k = key();
  const v = new Vault([k], "lodgify");
  for (const plain of ["", "a", "héllo ✓", "x".repeat(5000), JSON.stringify({ apiKey: "k".repeat(88), ids: [1, 2, 3] })]) {
    const sealed = v.sealText("connection", plain, "ctx");
    assert.match(sealed, /^[A-Za-z0-9_-]+$/);
    assert.equal(v.openText("connection", sealed, "ctx"), plain);
    assert.equal(v.openText("offer", sealed, "ctx"), null, "another purpose has another key");
    assert.equal(v.openText("connection", sealed, "other"), null, "the context is part of what is sealed");
    assert.equal(new Vault([k], "guesty").openText("connection", sealed, "ctx"), null, "another adapter derives another key from the same secret");
    assert.equal(new Vault([key()], "lodgify").openText("connection", sealed, "ctx"), null);
  }
  const bytes = randomBytes(300);
  assert.deepEqual(v.open("store", v.seal("store", bytes)), bytes);
});

test("the same text sealed twice is two different texts", () => {
  const v = new Vault([key()], "a");
  assert.notEqual(v.sealText("connection", "same"), v.sealText("connection", "same"));
});

test("a change anywhere in a sealed text is refused", () => {
  const v = new Vault([key()], "a");
  const sealed = v.seal("connection", "the business's key ".repeat(3));
  for (let i = 0; i < sealed.length; i++) {
    const changed = Buffer.from(sealed);
    changed[i] ^= 1;
    assert.equal(v.open("connection", changed), null, `byte ${i}`);
  }
  for (const cut of [0, 1, 5, 16, 32, sealed.length - 1]) assert.equal(v.open("connection", sealed.subarray(0, cut)), null);
  assert.equal(v.openText("connection", "not base64url!"), null);
  assert.equal(v.openText("connection", ""), null);
});

test("long text is packed before it is sealed, and a text that would unpack to more than 64 KiB is not opened", () => {
  const v = new Vault([key()], "a");
  const ids = Array.from({ length: 50 }, (_, i) => `60f1e2d3c4b5a69788${String(i).padStart(6, "0")}`).join(",");
  const sealed = v.seal("connection", ids);
  assert.ok(sealed.length < Buffer.byteLength(ids), "50 ids of 24 characters seal to less than they are");
  assert.equal(v.open("connection", sealed)?.toString(), ids);
  assert.equal(v.open("connection", v.seal("connection", "a".repeat(100_000))), null);
  // Text that does not get smaller is sealed as it is.
  const random = randomBytes(200);
  assert.equal(v.seal("connection", random)[0], 1);
  assert.equal(v.seal("connection", ids)[0], 2);
});

test("only a connection is packed: what else is sealed is as long as its text, whatever is in it", () => {
  const v = new Vault([key()], "a");
  const text = "A".repeat(400);
  for (const purpose of ["offer", "link", "ref", "store"] as const) {
    const sealed = v.seal(purpose, text);
    assert.equal(sealed[0], 1, `${purpose} is sealed as it is`);
    assert.equal(sealed.length, 5 + 12 + 400 + 16, "the text's length and a fixed amount");
    assert.equal(v.open(purpose, sealed)?.toString(), text);
  }
  // A secret sealed next to text someone else chose: a right guess and a wrong one of one length seal to one length.
  const secret = "token=s3cr3t-s3cr3t-s3cr3t-s3cr3t";
  const withGuess = (guess: string) => v.seal("link", `${guess.repeat(4)}|${secret}`).length;
  assert.equal(withGuess(secret), withGuess("token=XXXXXXXXXXXXXXXXXXXXXXXXXXX"));
  // Packed text sealed with another purpose's own key is refused, not unpacked: this kit never makes one.
  const keys = (v as unknown as { keys: { id: Buffer; derive: (purpose: string) => Buffer }[] }).keys[0];
  const packed = (purpose: string) => {
    const head = Buffer.concat([Buffer.from([2]), keys.id]);
    const nonce = randomBytes(12);
    const c = createCipheriv("aes-256-gcm", keys.derive(purpose), nonce, { authTagLength: 16 });
    c.setAAD(head);
    return Buffer.concat([head, nonce, c.update(deflateRawSync(Buffer.from(text))), c.final(), c.getAuthTag()]);
  };
  assert.equal(v.open("connection", packed("connection"))?.toString(), text, "made the way the vault makes one");
  for (const purpose of ["offer", "link", "ref", "store"] as const) assert.equal(v.open(purpose, packed(purpose)), null);
});

test("changing the secret key: the first key seals, every key in the ring opens, a dropped key ends its tokens", () => {
  const old = key();
  const next = key();
  const before = new Vault([old], "a");
  const sealedBefore = before.sealText("connection", "made before the change");
  const during = new Vault([next, old], "a");
  assert.equal(during.openText("connection", sealedBefore), "made before the change");
  const sealedDuring = during.sealText("connection", "made after");
  assert.equal(before.openText("connection", sealedDuring), null, "new tokens are sealed with the new key");
  const after = new Vault([next], "a");
  assert.equal(after.openText("connection", sealedDuring), "made after");
  assert.equal(after.openText("connection", sealedBefore), null, "the old key is gone, and so is what it sealed");
});

test("a tag is the same for the same data, and only this vault's keys make it", () => {
  const old = key();
  const next = key();
  const v = new Vault([next, old], "a");
  const tag = v.mac("ref", "booking 42");
  assert.equal(tag.length, 16);
  assert.deepEqual(v.mac("ref", "booking 42"), tag);
  assert.ok(v.macOk("ref", "booking 42", tag));
  assert.ok(!v.macOk("ref", "booking 43", tag));
  assert.ok(!v.macOk("link", "booking 42", tag));
  assert.ok(!v.macOk("ref", "booking 42", tag.subarray(0, 15)));
  assert.ok(!new Vault([next], "b").macOk("ref", "booking 42", tag));
  assert.ok(v.macOk("ref", "booking 42", new Vault([old], "a").mac("ref", "booking 42")), "a tag made before the key changed still checks");
});

test("a vault refuses a key that is not 32 bytes, and no key at all", () => {
  assert.throws(() => new Vault([], "a"));
  assert.throws(() => new Vault([randomBytes(16)], "a"));
});
