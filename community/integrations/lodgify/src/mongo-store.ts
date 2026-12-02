/** The production store: MongoDB, with TTL indexes so replay guards, offers, requests and unfinished connections clean themselves up. */
import { MongoClient, type Collection, type Db } from "mongodb";
import type { Booking, Connection, OfferRecord, Store } from "./store.ts";

type Doc = Record<string, unknown> & { _id: string };

/** After a failed start the next attempt waits this long, so a database that is down is not hammered. */
const RETRY_MS = 5_000;

export class MongoStore implements Store {
  private readonly uri: string;
  private readonly dbName: string;
  private client: MongoClient | null = null;
  private ready: Promise<Db> | null = null;
  private failedAt = 0;
  /** Give each adapter a database of its own: the collection names have no prefix. */
  constructor(uri: string, dbName = "bizplug_lodgify") {
    this.uri = uri;
    this.dbName = dbName;
    // Started at once, so a wrong address shows at start; a failure is reported by the call that needs the database.
    this.db().catch(() => undefined);
  }
  /**
   * The database, connected and indexed. A failed start is not kept: the next call after RETRY_MS connects again, so
   * a database that was down when the adapter started does not leave it answering 503 until a restart.
   */
  private db(): Promise<Db> {
    if (this.ready) return this.ready;
    if (Date.now() - this.failedAt < RETRY_MS) return Promise.reject(new Error("The database is not reachable."));
    const client = new MongoClient(this.uri, { serverSelectionTimeoutMS: 5_000 });
    const attempt = client.connect().then(async (c) => {
      const db = c.db(this.dbName);
      await Promise.all([
        db.collection("connections").createIndex({ tokenHash: 1 }, { unique: true }),
        db.collection("connections").createIndex({ pendingUntilDate: 1 }, { expireAfterSeconds: 0 }),
        db.collection("jtis").createIndex({ expiresAtDate: 1 }, { expireAfterSeconds: 0 }),
        db.collection("offers").createIndex({ expiresAtDate: 1 }, { expireAfterSeconds: 0 }),
        db.collection("bookings").createIndex({ expiresAtDate: 1 }, { expireAfterSeconds: 0 }),
      ]);
      return db;
    });
    this.client = client;
    this.ready = attempt;
    attempt.catch(() => {
      if (this.ready !== attempt) return;
      this.ready = null;
      this.client = null;
      this.failedAt = Date.now();
      client.close().catch(() => undefined);
    });
    return attempt;
  }
  async close() {
    const client = this.client;
    this.client = null;
    this.ready = null;
    await client?.close();
  }
  private async col(name: string): Promise<Collection<Doc>> {
    return (await this.db()).collection<Doc>(name);
  }
  private strip<T>(doc: Record<string, unknown> | null): T | null {
    if (!doc) return null;
    const { _id, expiresAtDate, pendingUntilDate, ...rest } = doc;
    void _id;
    void expiresAtDate;
    void pendingUntilDate;
    return rest as T;
  }
  /** TTL indexes run about once a minute, so an expired pending connection is also refused when read. */
  private live(c: Connection | null) {
    return c && (c.pendingUntil === undefined || c.pendingUntil > Date.now()) ? c : null;
  }
  async connectionByTokenHash(hash: string) {
    return this.live(this.strip<Connection>(await (await this.col("connections")).findOne({ tokenHash: hash })));
  }
  async connection(id: string) {
    return this.live(this.strip<Connection>(await (await this.col("connections")).findOne({ _id: id })));
  }
  async putConnection(c: Connection) {
    const doc: Doc = { _id: c.id, ...c, ...(c.pendingUntil !== undefined ? { pendingUntilDate: new Date(c.pendingUntil) } : {}) };
    await (await this.col("connections")).replaceOne({ _id: c.id }, doc, { upsert: true });
  }
  async updateConnection(id: string, patch: Partial<Connection>) {
    const set: Record<string, unknown> = {};
    const unset: Record<string, ""> = {};
    for (const [k, v] of Object.entries(patch)) {
      if (v === undefined) unset[k] = "";
      else set[k] = v;
    }
    if ("pendingUntil" in patch) {
      if (patch.pendingUntil === undefined) unset.pendingUntilDate = "";
      else set.pendingUntilDate = new Date(patch.pendingUntil);
    }
    const update = { ...(Object.keys(set).length ? { $set: set } : {}), ...(Object.keys(unset).length ? { $unset: unset } : {}) };
    if (Object.keys(update).length) await (await this.col("connections")).updateOne({ _id: id }, update);
  }
  async deleteConnection(id: string) {
    await (await this.col("connections")).deleteOne({ _id: id });
  }
  async rememberJti(jti: string, expiresAt: number) {
    try {
      await (await this.col("jtis")).insertOne({ _id: jti, expiresAtDate: new Date(expiresAt) });
      return true;
    } catch (e) {
      if ((e as { code?: number }).code === 11000) return false;
      throw e;
    }
  }
  async putOffer(o: OfferRecord) {
    await (await this.col("offers")).replaceOne({ _id: o.id }, { _id: o.id, ...o, expiresAtDate: new Date(o.expiresAt) }, { upsert: true });
  }
  async offer(id: string) {
    const o = this.strip<OfferRecord>(await (await this.col("offers")).findOne({ _id: id }));
    return o && o.expiresAt > Date.now() ? o : null;
  }
  async claimOffer(id: string, at: number, staleBefore: number) {
    const r = await (await this.col("offers")).updateOne(
      { _id: id, expiresAt: { $gt: Date.now() }, $or: [{ bookClaimedAt: { $exists: false } }, { bookClaimedAt: { $lt: staleBefore } }] },
      { $set: { bookClaimedAt: at } },
    );
    return r.modifiedCount === 1;
  }
  async releaseOffer(id: string) {
    await (await this.col("offers")).updateOne({ _id: id }, { $unset: { bookClaimedAt: "" } });
  }
  async setOfferEnquiry(id: string, enquiryId: number) {
    await (await this.col("offers")).updateOne({ _id: id }, { $set: { enquiryId } });
  }
  async putBooking(b: Booking) {
    await (await this.col("bookings")).replaceOne({ _id: b.id }, { _id: b.id, ...b, expiresAtDate: new Date(b.expiresAt) }, { upsert: true });
  }
  async booking(id: string) {
    const b = this.strip<Booking>(await (await this.col("bookings")).findOne({ _id: id }));
    return b && b.expiresAt > Date.now() ? b : null;
  }
}
