// The store's contract, on the in-memory store and, when TEST_MONGODB_URI is set, on MongoDB too.
import { test } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { MongoStore } from "../src/mongo-store.ts";
import { MemoryStore, type ConnectAttempt, type Connection, type OfferRecord, type Store } from "../src/store.ts";

const stores: [string, () => Store & { close?: () => Promise<void> }][] = [["memory", () => new MemoryStore()]];
if (process.env.TEST_MONGODB_URI) stores.push(["mongodb", () => new MongoStore(process.env.TEST_MONGODB_URI!, `bizplug_hospitable_test_${randomUUID().slice(0, 8)}`)]);

const connection = (over: Partial<Connection> = {}): Connection => {
  const id = randomUUID();
  return { id, tokenHash: `pending-${id}`, auth: { kind: "pat", token: "v1.sealed" }, propertyIds: [], label: "Hospitable", createdAt: new Date().toISOString(), ...over };
};
const attempt = (over: Partial<ConnectAttempt> = {}): ConnectAttempt => ({ id: randomUUID(), browserHash: "b", bizplugState: "state", returnUrl: "https://www.bizplug.ai/portal/integrations/return", expiresAt: Date.now() + 60_000, ...over });

for (const [name, make] of stores) {
  test(`${name}: connections by id and token hash; a patch sets and removes; a pending one expires`, async () => {
    const s = make();
    try {
      const c = connection({ pendingUntil: Date.now() + 60_000 });
      await s.putConnection(c);
      assert.deepEqual(await s.connection(c.id), c);
      assert.equal(await s.connectionByTokenHash("nope"), null);
      await s.updateConnection(c.id, { tokenHash: "abc", label: "Hospitable: 2 properties", pendingUntil: undefined });
      const done = await s.connectionByTokenHash("abc");
      const { pendingUntil: _was, ...rest } = c;
      void _was;
      assert.deepEqual(done, { ...rest, tokenHash: "abc", label: "Hospitable: 2 properties" });
      assert.ok(!("pendingUntil" in done!), "the key is removed, not kept as null");
      await s.updateConnection(c.id, { auth: { kind: "oauth", access: "a", accessExpiresAt: 5, refresh: "r", previousRefresh: "p" }, lastForcedRefreshAt: 7 });
      assert.deepEqual((await s.connection(c.id))!.auth, { kind: "oauth", access: "a", accessExpiresAt: 5, refresh: "r", previousRefresh: "p" });
      const old = connection({ pendingUntil: Date.now() - 1 });
      await s.putConnection(old);
      assert.equal(await s.connection(old.id), null, "an expired pending connection is not read");
      await s.deleteConnection(c.id);
      assert.equal(await s.connection(c.id), null);
      await s.updateConnection(c.id, { label: "gone" });
      assert.equal(await s.connection(c.id), null, "a patch does not bring a connection back");
    } finally {
      await s.close?.();
    }
  });

  test(`${name}: a jti once; offers until they expire`, async () => {
    const s = make();
    try {
      const jti = randomUUID();
      assert.equal(await s.rememberJti(jti, Date.now() + 60_000), true);
      assert.equal(await s.rememberJti(jti, Date.now() + 60_000), false);
      const o: OfferRecord = { id: randomUUID(), connectionId: "c", unit: "u", checkIn: "2027-03-12", checkOut: "2027-03-15", adults: 2, children: 0, quoteId: "q", total: 100, currency: "USD", validUntil: Date.now() + 1000, checkout: ["partner_link"], bookingUrl: "https://booking.hospitable.com/book/x", expiresAt: Date.now() + 60_000 };
      await s.putOffer(o);
      assert.deepEqual(await s.offer(o.id), o);
      await s.putOffer({ ...o, expiresAt: Date.now() - 1 });
      assert.equal(await s.offer(o.id), null);
    } finally {
      await s.close?.();
    }
  });

  test(`${name}: an attempt is claimed once, even at the same moment, and its code is taken once`, async () => {
    const s = make();
    try {
      const a = attempt();
      await s.putAttempt(a);
      const patch = (n: number) => ({ codeHash: `code-${n}`, codeIssuedAt: Date.now(), connectionId: `conn-${n}` });
      const claims = await Promise.all([1, 2, 3, 4].map((n) => s.claimAttempt(a.id, patch(n))));
      const won = claims.filter(Boolean);
      assert.equal(won.length, 1, "one claim wins");
      assert.equal(won[0]!.bizplugState, "state");
      assert.equal(await s.claimAttempt(a.id, patch(9)), null);
      assert.equal(await s.claimAttempt("unknown", patch(9)), null);
      const takes = await Promise.all([1, 2, 3].map(() => s.takeAttemptByCode(won[0]!.codeHash!)));
      assert.equal(takes.filter(Boolean).length, 1, "a code is taken once");
      assert.equal(await s.takeAttemptByCode("code-9"), null);
      const expired = attempt({ expiresAt: Date.now() - 1 });
      await s.putAttempt(expired);
      assert.equal(await s.claimAttempt(expired.id, patch(5)), null, "an expired attempt is not claimed");
    } finally {
      await s.close?.();
    }
  });
}
