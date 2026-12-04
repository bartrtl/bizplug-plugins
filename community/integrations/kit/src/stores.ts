/**
 * Opens the store STORE_URL names. One store serves every adapter: each writes under its own id.
 *
 *   (not set)                     memory: one process, gone at a restart
 *   file:./data/adapters.db       a SQLite file (Node's built-in node:sqlite): survives a restart, one machine
 *   redis://  rediss://           Redis or anything that speaks its protocol: survives a restart, any number of instances
 *   mongodb://  mongodb+srv://    MongoDB (`npm install mongodb` next to the kit): the same
 *
 * MONGODB_URI is read when STORE_URL is not set, for adapters deployed before the kit.
 */
import { MemoryKv, scoped, type Kv } from "./store.ts";
import type { Env } from "./config.ts";

/** Keys start with this in a store shared with other software. STORE_PREFIX changes it. */
export const STORE_PREFIX = "bizplug:";

export async function openStore(env: Env): Promise<Kv> {
  const url = (env.STORE_URL ?? env.MONGODB_URI ?? "").trim();
  const prefix = env.STORE_PREFIX ?? STORE_PREFIX;
  if (!url || url === "memory:") return new MemoryKv();
  let kv: Kv;
  if (url.startsWith("file:")) kv = await (await import("./store-file.ts")).openFileKv(url.slice("file:".length).replace(/^\/\/(?=\/)/, ""));
  else if (/^rediss?:\/\//.test(url)) kv = await (await import("./store-redis.ts")).openRedisKv(url);
  else if (/^mongodb(\+srv)?:\/\//.test(url)) kv = await (await import("./store-mongo.ts")).openMongoKv(url, { db: env.STORE_DB ?? env.MONGODB_DB });
  // Never the address itself in the message: it may carry a password.
  else throw new Error("STORE_URL must start with file:, redis://, rediss://, mongodb:// or mongodb+srv://");
  return prefix ? withClose(scoped(kv, prefix), kv) : kv;
}

function withClose(view: Kv, kv: Kv): Kv {
  return { ...view, close: () => kv.close?.() ?? Promise.resolve() };
}
