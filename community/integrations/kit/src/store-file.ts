/**
 * The store in one file, with Node's built-in SQLite (node:sqlite; Node prints that it is experimental). Nothing to
 * install and no server to run: for an adapter on one machine that should remember across restarts. Several
 * processes on that machine may share the file; machines cannot.
 */
import { mkdirSync } from "node:fs";
import { dirname, resolve } from "node:path";
import type { Kv } from "./store.ts";

type Statement = { run: (...args: (string | number | null)[]) => { changes: number | bigint }; get: (...args: (string | number | null)[]) => Record<string, unknown> | undefined };
type Database = { exec: (sql: string) => void; prepare: (sql: string) => Statement; close: () => void };

/** Expired rows are deleted this often. Reads never see them either way. */
const SWEEP_MS = 10 * 60_000;

export async function openFileKv(path: string, now: () => number = Date.now): Promise<Kv> {
  if (!path) throw new Error("STORE_URL file: needs a path, like file:./data/adapters.db");
  let sqlite: { DatabaseSync: new (file: string) => Database };
  try {
    sqlite = (await import("node:sqlite")) as unknown as typeof sqlite;
  } catch {
    throw new Error("STORE_URL file: needs Node's built-in SQLite (Node 22.13 or later).");
  }
  const file = resolve(path);
  mkdirSync(dirname(file), { recursive: true });
  const db = new sqlite.DatabaseSync(file);
  // WAL: readers and one writer at once, also from another process. A writer waits up to 2 seconds for its turn.
  db.exec("PRAGMA journal_mode = WAL; PRAGMA synchronous = NORMAL; PRAGMA busy_timeout = 2000;");
  db.exec("CREATE TABLE IF NOT EXISTS kv (k TEXT PRIMARY KEY, v TEXT NOT NULL, e INTEGER) WITHOUT ROWID;");
  const get = db.prepare("SELECT v FROM kv WHERE k = ? AND (e IS NULL OR e > ?)");
  const set = db.prepare("INSERT INTO kv (k, v, e) VALUES (?, ?, ?) ON CONFLICT(k) DO UPDATE SET v = excluded.v, e = excluded.e");
  // One statement, so one atomic step: the row is written when absent, or replaced when its time is up; else untouched.
  const add = db.prepare("INSERT INTO kv (k, v, e) VALUES (?, ?, ?) ON CONFLICT(k) DO UPDATE SET v = excluded.v, e = excluded.e WHERE kv.e IS NOT NULL AND kv.e <= ?");
  const del = db.prepare("DELETE FROM kv WHERE k = ?");
  const sweep = db.prepare("DELETE FROM kv WHERE e IS NOT NULL AND e <= ?");
  const timer = setInterval(() => {
    try {
      sweep.run(now());
    } catch {
      // Tried again at the next turn.
    }
  }, SWEEP_MS);
  timer.unref();
  return {
    durable: true,
    kind: "file",
    async get(key) {
      const row = get.get(key, now());
      return row ? String(row.v) : null;
    },
    async set(key, value, ttlMs) {
      set.run(key, value, ttlMs === undefined ? null : now() + ttlMs);
    },
    async add(key, value, ttlMs) {
      const at = now();
      return Number(add.run(key, value, at + ttlMs, at).changes) === 1;
    },
    async delete(key) {
      del.run(key);
    },
    async close() {
      clearInterval(timer);
      db.close();
    },
  };
}
