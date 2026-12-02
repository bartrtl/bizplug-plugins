/**
 * The store's contract, run on the memory store and, when TEST_MONGODB_URI is set, on MongoDB too:
 *   TEST_MONGODB_URI=mongodb://127.0.0.1:27017 npm test
 */
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { test } from "node:test";
import { MongoStore } from "../src/mongo-store.ts";
import { MemoryStore, type Booking, type Connection, type OfferRecord, type Store } from "../src/store.ts";

const connection = (over: Partial<Connection> = {}): Connection => {
  const id = randomUUID();
  return { id, tokenHash: `hash-${id}`, apiKey: "sealed", propertyIds: [501], currency: "EUR", label: "Lodgify", createdAt: new Date().toISOString(), ...over };
};
const offer = (over: Partial<OfferRecord> = {}): OfferRecord => ({
  id: randomUUID(),
  connectionId: "c1",
  unit: "501-901",
  propertyId: 501,
  roomTypeId: 901,
  checkIn: "2027-03-12",
  checkOut: "2027-03-14",
  adults: 2,
  children: 0,
  total: 29305,
  currency: "EUR",
  validUntil: Date.now() + 600_000,
  checkout: ["host_confirms"],
  expiresAt: Date.now() + 86_400_000,
  ...over,
});

function contract(name: string, make: () => { store: Store; close: () => Promise<void> }) {
  test(`${name}: connections are found by token hash, patched and removed`, async () => {
    const { store, close } = make();
    try {
      const c = connection({ bookingUrl: "https://casa.example/book", pendingUntil: Date.now() + 60_000 });
      await store.putConnection(c);
      assert.deepEqual(await store.connection(c.id), c);
      assert.deepEqual(await store.connectionByTokenHash(c.tokenHash), c);
      await store.updateConnection(c.id, { tokenHash: "final", label: "Lodgify: 1 rental", pendingUntil: undefined, bookingUrl: undefined });
      const { pendingUntil: _p, bookingUrl: _b, ...rest } = c;
      assert.deepEqual(await store.connectionByTokenHash("final"), { ...rest, tokenHash: "final", label: "Lodgify: 1 rental" });
      assert.equal(await store.connectionByTokenHash(c.tokenHash), null);
      await store.deleteConnection(c.id);
      assert.equal(await store.connection(c.id), null);
      assert.equal(await store.connectionByTokenHash("nobody"), null);
    } finally {
      await close();
    }
  });

  test(`${name}: an unfinished connection is gone when its time is up`, async () => {
    const { store, close } = make();
    try {
      const c = connection({ pendingUntil: Date.now() - 1 });
      await store.putConnection(c);
      assert.equal(await store.connection(c.id), null);
      assert.equal(await store.connectionByTokenHash(c.tokenHash), null);
    } finally {
      await close();
    }
  });

  test(`${name}: a jti is remembered once`, async () => {
    const { store, close } = make();
    try {
      const jti = randomUUID();
      assert.equal(await store.rememberJti(jti, Date.now() + 60_000), true);
      assert.equal(await store.rememberJti(jti, Date.now() + 60_000), false);
      assert.equal(await store.rememberJti(randomUUID(), Date.now() + 60_000), true);
    } finally {
      await close();
    }
  });

  test(`${name}: offers are kept until they expire and claimed by one caller`, async () => {
    const { store, close } = make();
    try {
      const o = offer({ bookingUrl: "https://casa.example/book" });
      await store.putOffer(o);
      assert.deepEqual(await store.offer(o.id), o);
      const gone = offer({ expiresAt: Date.now() - 1 });
      await store.putOffer(gone);
      assert.equal(await store.offer(gone.id), null);
      assert.equal(await store.claimOffer(gone.id, Date.now(), 0), false);
      assert.equal(await store.claimOffer(randomUUID(), Date.now(), 0), false);

      const at = Date.now();
      const claims = await Promise.all(Array.from({ length: 8 }, () => store.claimOffer(o.id, at, at - 120_000)));
      assert.equal(claims.filter(Boolean).length, 1, "one of eight at once");
      assert.equal(await store.claimOffer(o.id, at + 1, at - 120_000), false);
      // A claim older than the stale mark was left by a call that died: it may be taken over.
      assert.equal(await store.claimOffer(o.id, at + 200_000, at + 1), true);
      await store.releaseOffer(o.id);
      assert.equal(await store.claimOffer(o.id, at + 5, at - 120_000), true);
      assert.equal((await store.offer(o.id))!.bookClaimedAt, at + 5);
    } finally {
      await close();
    }
  });

  test(`${name}: a booking is kept under the offer's id, and the enquiry id is written onto the offer`, async () => {
    const { store, close } = make();
    try {
      const o = offer();
      await store.putOffer(o);
      await store.setOfferEnquiry(o.id, 7001);
      assert.equal((await store.offer(o.id))!.enquiryId, 7001);
      await store.setOfferEnquiry(randomUUID(), 1);
      const b: Booking = { id: o.id, connectionId: "c1", enquiryId: 7001, total: 29305, currency: "EUR", createdAt: new Date().toISOString(), expiresAt: Date.now() + 86_400_000 };
      await store.putBooking(b);
      assert.deepEqual(await store.booking(b.id), b);
      assert.equal(await store.booking(randomUUID()), null);
      const old: Booking = { ...b, id: randomUUID(), expiresAt: Date.now() - 1 };
      await store.putBooking(old);
      assert.equal(await store.booking(old.id), null);
    } finally {
      await close();
    }
  });
}

contract("memory", () => ({ store: new MemoryStore(), close: async () => undefined }));

const uri = process.env.TEST_MONGODB_URI;
if (uri) {
  contract("mongodb", () => {
    const store = new MongoStore(uri, `bizplug_lodgify_test_${randomUUID().slice(0, 8)}`);
    return { store, close: () => store.close() };
  });
} else {
  test("mongodb: the same contract", { skip: "set TEST_MONGODB_URI to run it" }, () => undefined);
}
