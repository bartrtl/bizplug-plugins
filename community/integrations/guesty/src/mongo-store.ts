/** The production store: MongoDB, with TTL indexes so replay guards and offers clean themselves up. */
import { MongoClient, type Collection, type Db } from "mongodb";
import type { Booking, Connection, OfferRecord, Store, StoredBookingState } from "./store.ts";

type WithDate<T> = T & { expiresAtDate?: Date };

/** After a failed start the next attempt waits this long, so a database that is down is not hammered. */
const RETRY_MS = 5_000;

export class MongoStore implements Store {
  private readonly uri: string;
  private readonly dbName: string;
  private client: MongoClient | null = null;
  private ready: Promise<Db> | null = null;
  private failedAt = 0;
  /** Give each adapter a database of its own: the collection names have no prefix. */
  constructor(uri: string, dbName = "bizplug_guesty") {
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
        db.collection("jtis").createIndex({ expiresAtDate: 1 }, { expireAfterSeconds: 0 }),
        db.collection("offers").createIndex({ expiresAtDate: 1 }, { expireAfterSeconds: 0 }),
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
  private async col<T extends object>(name: string): Promise<Collection<T & { _id: string }>> {
    return (await this.db()).collection<T & { _id: string }>(name);
  }
  private strip<T>(doc: (T & { _id: string; expiresAtDate?: Date }) | null): T | null {
    if (!doc) return null;
    const { _id, expiresAtDate, ...rest } = doc;
    void _id;
    void expiresAtDate;
    return rest as T;
  }
  async connectionByTokenHash(hash: string) {
    return this.strip<Connection>(await (await this.col<Connection>("connections")).findOne({ tokenHash: hash } as never));
  }
  async connection(id: string) {
    return this.strip<Connection>(await (await this.col<Connection>("connections")).findOne({ _id: id } as never));
  }
  async putConnection(c: Connection) {
    await (await this.col<Connection>("connections")).replaceOne({ _id: c.id } as never, { _id: c.id, ...c } as never, { upsert: true });
  }
  async updateConnection(id: string, patch: Partial<Connection>) {
    await (await this.col<Connection>("connections")).updateOne({ _id: id } as never, { $set: patch } as never);
  }
  async deleteConnection(id: string) {
    await (await this.col<Connection>("connections")).deleteOne({ _id: id } as never);
  }
  async rememberJti(jti: string, expiresAt: number) {
    try {
      await (await this.col<{ expiresAtDate: Date }>("jtis")).insertOne({ _id: jti, expiresAtDate: new Date(expiresAt) } as never);
      return true;
    } catch (e) {
      if ((e as { code?: number }).code === 11000) return false;
      throw e;
    }
  }
  async putOffer(o: OfferRecord) {
    const doc: WithDate<OfferRecord> & { _id: string } = { _id: o.id, ...o, expiresAtDate: new Date(o.expiresAt) };
    await (await this.col<OfferRecord>("offers")).replaceOne({ _id: o.id } as never, doc as never, { upsert: true });
  }
  async offer(id: string) {
    const o = this.strip<OfferRecord>(await (await this.col<OfferRecord>("offers")).findOne({ _id: id } as never));
    return o && o.expiresAt > Date.now() ? o : null;
  }
  async putBooking(b: Booking) {
    await (await this.col<Booking>("bookings")).replaceOne({ _id: b.id } as never, { _id: b.id, ...b } as never, { upsert: true });
  }
  async booking(id: string) {
    return this.strip<Booking>(await (await this.col<Booking>("bookings")).findOne({ _id: id } as never));
  }
  async updateBooking(id: string, patch: Partial<Booking>) {
    await (await this.col<Booking>("bookings")).updateOne({ _id: id } as never, { $set: patch } as never);
  }
  async transitionBooking(id: string, states: StoredBookingState[], patch: Partial<Booking>, staleBefore?: number) {
    const filter: Record<string, unknown> = { _id: id, state: { $in: states } };
    if (staleBefore !== undefined) filter.$or = [{ claimedAt: { $exists: false } }, { claimedAt: { $lt: staleBefore } }];
    const r = await (await this.col<Booking>("bookings")).updateOne(filter as never, { $set: patch } as never);
    return r.matchedCount === 1;
  }
}
