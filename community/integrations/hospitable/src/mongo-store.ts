/** The production store: MongoDB, with TTL indexes so replay guards, offers and unfinished connections clean themselves up. */
import { MongoClient, type Collection, type Db } from "mongodb";
import type { ConnectAttempt, Connection, OfferRecord, Store } from "./store.ts";

type Doc = Record<string, unknown> & { _id: string };

export class MongoStore implements Store {
  private readonly ready: Promise<Db>;
  private readonly client: MongoClient;
  constructor(uri: string, dbName = "bizplug_hospitable") {
    const client = new MongoClient(uri);
    this.client = client;
    this.ready = client.connect().then(async (c) => {
      const db = c.db(dbName);
      await Promise.all([
        db.collection("connections").createIndex({ tokenHash: 1 }, { unique: true }),
        db.collection("connections").createIndex({ pendingUntilDate: 1 }, { expireAfterSeconds: 0 }),
        db.collection("jtis").createIndex({ expiresAtDate: 1 }, { expireAfterSeconds: 0 }),
        db.collection("offers").createIndex({ expiresAtDate: 1 }, { expireAfterSeconds: 0 }),
        db.collection("attempts").createIndex({ expiresAtDate: 1 }, { expireAfterSeconds: 0 }),
        db.collection("attempts").createIndex({ codeHash: 1 }, { sparse: true }),
      ]);
      return db;
    });
  }
  async close() {
    await this.client.close();
  }
  private async col(name: string): Promise<Collection<Doc>> {
    return (await this.ready).collection<Doc>(name);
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
  async putAttempt(a: ConnectAttempt) {
    await (await this.col("attempts")).replaceOne({ _id: a.id }, { _id: a.id, ...a, expiresAtDate: new Date(a.expiresAt) }, { upsert: true });
  }
  async claimAttempt(id: string, patch: Pick<ConnectAttempt, "codeHash" | "codeIssuedAt" | "connectionId">) {
    const doc = await (await this.col("attempts")).findOneAndUpdate({ _id: id, codeHash: { $exists: false }, expiresAt: { $gt: Date.now() } }, { $set: patch }, { returnDocument: "after" });
    return this.strip<ConnectAttempt>(doc);
  }
  async takeAttemptByCode(codeHash: string) {
    const a = this.strip<ConnectAttempt>(await (await this.col("attempts")).findOneAndDelete({ codeHash }));
    return a && a.expiresAt > Date.now() ? a : null;
  }
}
