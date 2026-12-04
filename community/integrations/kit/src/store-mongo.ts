/**
 * The store in MongoDB: one collection, one document per key. The only store that needs a package: run
 * `npm install mongodb` next to the kit or next to the adapter you start; the kit itself still needs none.
 *
 *   mongodb://...  mongodb+srv://...      the database in the address, or STORE_DB, or "bizplug_adapters"
 *
 * Every adapter writes to the same collection under its own prefix, so one database and one database user serve
 * them all.
 */
import { createRequire } from "node:module";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import type { Kv } from "./store.ts";

const COLLECTION = "adapter_kv";
const DEFAULT_DB = "bizplug_adapters";

type Doc = { _id: string; v: string; e: Date | null };
type Filter = Record<string, unknown>;
type Collection = {
  findOne(filter: Filter, options?: { projection?: Record<string, number> }): Promise<Doc | null>;
  updateOne(filter: Filter, update: Record<string, unknown>, options?: { upsert?: boolean }): Promise<{ matchedCount: number; upsertedCount: number }>;
  deleteOne(filter: Filter): Promise<unknown>;
  createIndex(keys: Record<string, number>, options?: Record<string, unknown>): Promise<string>;
};
type Client = { connect(): Promise<unknown>; db(name?: string): { collection(name: string): Collection }; close(): Promise<void> };
/** The part of the `mongodb` package this store uses. */
export type MongoDriver = { MongoClient: new (url: string, options?: Record<string, unknown>) => Client };
type Driver = MongoDriver;

/** The driver from where the kit is, or from where the adapter was started. */
async function loadDriver(): Promise<Driver> {
  // A variable, so nothing tries to find the package when it is not used.
  const name = "mongodb";
  try {
    return (await import(name)) as Driver;
  } catch {
    try {
      return createRequire(pathToFileURL(join(process.cwd(), "package.json")))(name) as Driver;
    } catch {
      throw new Error("STORE_URL names MongoDB, which needs its driver: run `npm install mongodb` (no other store needs a package).");
    }
  }
}

export async function openMongoKv(url: string, options: { db?: string; now?: () => number; driver?: MongoDriver } = {}): Promise<Kv> {
  const now = options.now ?? Date.now;
  const { MongoClient } = options.driver ?? (await loadDriver());
  // The database the address names, when it names one; never the driver's own default ("test").
  const named = /^mongodb(?:\+srv)?:\/\/[^/?]+\/([^?]+)/.exec(url)?.[1];
  let client: Client;
  let kv: Collection;
  try {
    client = new MongoClient(url, { serverSelectionTimeoutMS: 5000, maxPoolSize: 10, appName: "bizplug-adapter-kit" });
    await client.connect();
    kv = client.db(options.db?.trim() || (named ? decodeURIComponent(named) : DEFAULT_DB)).collection(COLLECTION);
    // MongoDB deletes a document once `e` has passed (within a minute or so); reads never see one whose time is up.
    await kv.createIndex({ e: 1 }, { expireAfterSeconds: 0 });
  } catch {
    // Never the driver's own words: they can repeat the address, and the address carries a password.
    throw new Error("The MongoDB store in STORE_URL could not be reached, or refused the user in the address.");
  }
  const until = (ttlMs?: number) => (ttlMs === undefined ? null : new Date(now() + ttlMs));
  return {
    durable: true,
    kind: "mongodb",
    async get(key) {
      const doc = await kv.findOne({ _id: key, $or: [{ e: null }, { e: { $gt: new Date(now()) } }] }, { projection: { v: 1 } });
      return doc ? doc.v : null;
    },
    async set(key, value, ttlMs) {
      await kv.updateOne({ _id: key }, { $set: { v: value, e: until(ttlMs) } }, { upsert: true });
    },
    /**
     * One operation, so one atomic step. It matches only a key whose time is up, and writes over that. A key that is
     * absent is inserted. A key that is still held matches nothing, the insert that follows meets the unique `_id`,
     * and MongoDB answers "duplicate key" (11000): that is the "no" of this call, for exactly one of any number of
     * callers.
     */
    async add(key, value, ttlMs) {
      try {
        const r = await kv.updateOne({ _id: key, e: { $lte: new Date(now()) } }, { $set: { v: value, e: until(ttlMs) } }, { upsert: true });
        return r.matchedCount + r.upsertedCount === 1;
      } catch (e) {
        if ((e as { code?: number }).code === 11000) return false;
        throw e;
      }
    },
    async delete(key) {
      await kv.deleteOne({ _id: key });
    },
    async close() {
      await client.close();
    },
  };
}
