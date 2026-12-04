/**
 * The little an adapter has to remember, and nothing else.
 *
 * A connection is not kept here: it travels sealed inside the connection token BizPlug holds (kit.ts). What is left
 * is short-lived and small: which request signatures were already used, which booking is being made right now, a
 * booking system's access token that may only be asked for a few times a day. Four operations cover all of it, so
 * any key-value store can hold it, and one store serves every adapter (each writes under its own prefix).
 *
 * With no store configured this is kept in memory: right for one process, gone at a restart. stores.ts opens the
 * others (a file, Redis, MongoDB).
 */
export interface Kv {
  /** The value, or null when the key is absent or its time is up. */
  get(key: string): Promise<string | null>;
  /** Writes the value. With `ttlMs` it is gone after that long; without, it stays. */
  set(key: string, value: string, ttlMs?: number): Promise<void>;
  /**
   * Writes the value only when the key is absent (or its time is up), as one atomic step: of any number of callers
   * at the same moment, on any number of machines, exactly one gets true. Every "only once" in an adapter is this.
   */
  add(key: string, value: string, ttlMs: number): Promise<boolean>;
  delete(key: string): Promise<void>;
  /** What is written survives a restart of the adapter. */
  readonly durable: boolean;
  /** A word for the log: "memory", "file", "redis", "mongodb". */
  readonly kind: string;
  close?(): Promise<void>;
}

/** No more entries than this are kept in memory; the ones that expire soonest go first. */
const MEMORY_MAX = 200_000;

export class MemoryKv implements Kv {
  readonly durable = false;
  readonly kind = "memory";
  private readonly map = new Map<string, { value: string; until: number }>();
  private readonly now: () => number;
  private readonly max: number;
  private sweptAt = 0;

  constructor(now: () => number = Date.now, max = MEMORY_MAX) {
    this.now = now;
    this.max = max;
  }

  private live(key: string) {
    const hit = this.map.get(key);
    if (!hit) return null;
    if (hit.until <= this.now()) {
      this.map.delete(key);
      return null;
    }
    return hit;
  }

  /** Expired entries are dropped once a minute at most, and when the map is full. */
  private sweep(force = false) {
    const now = this.now();
    if (!force && now - this.sweptAt < 60_000) return;
    this.sweptAt = now;
    for (const [k, v] of this.map) if (v.until <= now) this.map.delete(k);
    if (this.map.size < this.max) return;
    // Still full of live entries: the ones closest to their end make room.
    const soonest = [...this.map].sort((a, b) => a[1].until - b[1].until).slice(0, Math.ceil(this.max / 10));
    for (const [k] of soonest) this.map.delete(k);
  }

  private put(key: string, value: string, ttlMs?: number) {
    if (this.map.size >= this.max) this.sweep(true);
    else this.sweep();
    this.map.set(key, { value, until: ttlMs === undefined ? Number.POSITIVE_INFINITY : this.now() + ttlMs });
  }

  async get(key: string) {
    return this.live(key)?.value ?? null;
  }
  async set(key: string, value: string, ttlMs?: number) {
    this.put(key, value, ttlMs);
  }
  async add(key: string, value: string, ttlMs: number) {
    if (this.live(key)) return false;
    this.put(key, value, ttlMs);
    return true;
  }
  async delete(key: string) {
    this.map.delete(key);
  }
  /** How many entries are held (tests). */
  get size() {
    return this.map.size;
  }
}

/** The same store under a prefix: what one adapter writes, another never reads. */
export function scoped(kv: Kv, prefix: string): Kv {
  return {
    durable: kv.durable,
    kind: kv.kind,
    get: (key) => kv.get(prefix + key),
    set: (key, value, ttlMs) => kv.set(prefix + key, value, ttlMs),
    add: (key, value, ttlMs) => kv.add(prefix + key, value, ttlMs),
    delete: (key) => kv.delete(prefix + key),
  };
}

/** A JSON value, or null when the key is absent or does not hold JSON. */
export async function getJson<T>(kv: Kv, key: string): Promise<T | null> {
  const text = await kv.get(key);
  if (text === null) return null;
  try {
    return JSON.parse(text) as T;
  } catch {
    return null;
  }
}

export const setJson = (kv: Kv, key: string, value: unknown, ttlMs?: number) => kv.set(key, JSON.stringify(value), ttlMs);
