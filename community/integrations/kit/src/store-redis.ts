/**
 * The store in Redis, or anything that speaks its protocol (Valkey, Upstash, KeyDB, Dragonfly...), with no package:
 * the four commands the kit needs (GET, SET, SET NX, DEL) over one socket, written here.
 *
 *   redis://[user[:password]@]host[:port][/db]      rediss:// for TLS
 *
 * One connection, commands sent as they come and answered in order, so any number of requests share it without
 * waiting for each other. A connection that drops or stops answering is closed, and the next command opens a new
 * one; the commands that were waiting on it fail, and the adapter answers 503. A single Redis, or a managed one
 * behind one address: Redis Cluster's redirects are not followed.
 */
import { connect as tcpConnect, isIP, type Socket } from "node:net";
import { connect as tlsConnect } from "node:tls";
import type { Kv } from "./store.ts";

type Reply = string | number | null | Reply[];
type Waiting = { resolve: (r: Reply) => void; reject: (e: Error) => void };
/** One connection: its socket, the bytes not yet read as a reply, and the commands waiting for theirs, in order. */
type Link = { socket: Socket; buffer: Buffer; waiting: Waiting[]; dead: boolean };

const COMMAND_TIMEOUT_MS = 3_000;
const CONNECT_TIMEOUT_MS = 5_000;
/** After a failed connection the next attempt waits this long, so a store that is down is not hammered. */
const RETRY_MS = 1_000;
const CRLF = Buffer.from("\r\n");

/** One reply at the start of `buf`, with how many bytes it took; null when it is not all there yet. */
export function parseReply(buf: Buffer, at = 0): { value: Reply | Error; next: number } | null {
  const end = buf.indexOf(CRLF, at);
  if (end < 0) return null;
  const line = buf.toString("utf8", at + 1, end);
  const next = end + 2;
  // A length that is not a whole number would leave the reader where it stands, for ever: the answer is refused instead.
  const whole = () => {
    const n = /^-?\d{1,15}$/.test(line) ? Number(line) : NaN;
    if (!Number.isSafeInteger(n)) throw new Error("The store's answer was not understood.");
    return n;
  };
  switch (String.fromCharCode(buf[at])) {
    case "+":
      return { value: line, next };
    case "-":
      return { value: new Error(line), next };
    case ":":
      return { value: whole(), next };
    case "$": {
      const len = whole();
      if (len < 0) return { value: null, next };
      if (buf.length < next + len + 2) return null;
      return { value: buf.toString("utf8", next, next + len), next: next + len + 2 };
    }
    case "*": {
      const count = whole();
      if (count < 0) return { value: null, next };
      const items: Reply[] = [];
      let pos = next;
      for (let i = 0; i < count; i++) {
        const item = parseReply(buf, pos);
        if (!item) return null;
        items.push(item.value instanceof Error ? item.value.message : item.value);
        pos = item.next;
      }
      return { value: items, next: pos };
    }
    default:
      throw new Error("The store's answer was not understood.");
  }
}

const encode = (args: string[]) => Buffer.concat([Buffer.from(`*${args.length}\r\n`), ...args.map((a) => Buffer.from(`$${Buffer.byteLength(a)}\r\n${a}\r\n`))]);

/**
 * `ca` adds certificate authorities to trust for rediss:// (tests, or a private one given in code). A deployment
 * with a private authority sets Node's own NODE_EXTRA_CA_CERTS instead. The server's certificate and its name are
 * always checked.
 */
export async function openRedisKv(url: string, options: { ca?: string | Buffer } = {}): Promise<Kv> {
  let u: URL;
  try {
    u = new URL(url);
  } catch {
    throw new Error("STORE_URL is not a redis:// address");
  }
  const tls = u.protocol === "rediss:";
  const host = u.hostname.replace(/^\[|\]$/g, "");
  const port = Number(u.port) || 6379;
  const user = decodeURIComponent(u.username);
  const password = decodeURIComponent(u.password);
  const db = u.pathname.length > 1 ? Number(u.pathname.slice(1)) : 0;
  if (!host || !Number.isInteger(db) || db < 0) throw new Error("STORE_URL is not a redis:// address");

  let current: Promise<Link> | null = null;
  /** The connection in use, for the common case: no promise in the way of a command. */
  let live: Link | null = null;
  let failedAt = Number.NEGATIVE_INFINITY;
  let closed = false;

  /** Ends a connection: everything waiting on it fails. The next command opens a new one. */
  function drop(link: Link, why: string) {
    if (link.dead) return;
    link.dead = true;
    link.socket.destroy();
    for (const w of link.waiting.splice(0)) w.reject(new Error(why));
  }

  function send(link: Link, args: string[]): Promise<Reply> {
    if (link.dead) return Promise.reject(new Error("The connection to the store was lost."));
    return new Promise<Reply>((resolve, reject) => {
      // Answers come in the order of the questions: one that never comes would shift every later one, so the connection ends.
      const timer = setTimeout(() => drop(link, "The store did not answer in time."), COMMAND_TIMEOUT_MS);
      link.waiting.push({ resolve: (r) => (clearTimeout(timer), resolve(r)), reject: (e) => (clearTimeout(timer), reject(e)) });
      link.socket.write(encode(args));
    });
  }

  function read(link: Link, chunk: Buffer) {
    link.buffer = link.buffer.length ? Buffer.concat([link.buffer, chunk]) : chunk;
    for (;;) {
      let reply: ReturnType<typeof parseReply>;
      try {
        reply = parseReply(link.buffer);
      } catch {
        return drop(link, "The store's answer was not understood.");
      }
      if (!reply) return;
      link.buffer = link.buffer.subarray(reply.next);
      const w = link.waiting.shift();
      if (!w) continue;
      // An error's own words may name a key or a user: only that the store refused is passed on.
      if (reply.value instanceof Error)
        w.reject(new Error(/^(NOAUTH|WRONGPASS|NOPERM)/.test(reply.value.message) ? "The store asks for a password STORE_URL does not give, or refused the one it gives." : "The store refused a command."));
      else w.resolve(reply.value);
    }
  }

  function open(): Promise<Link> {
    return new Promise<Link>((resolve, reject) => {
      const socket: Socket = tls ? tlsConnect({ host, port, ...(isIP(host) ? {} : { servername: host }), ...(options.ca ? { ca: options.ca } : {}) }) : tcpConnect({ host, port });
      const link: Link = { socket, buffer: Buffer.alloc(0), waiting: [], dead: false };
      const timer = setTimeout(() => socket.destroy(), CONNECT_TIMEOUT_MS);
      socket.setNoDelay(true);
      socket.setKeepAlive(true, 30_000);
      socket.on("data", (chunk: Buffer) => read(link, chunk));
      socket.on("error", () => undefined);
      socket.once("close", () => {
        clearTimeout(timer);
        drop(link, "The connection to the store was lost.");
        reject(new Error("The store is not reachable."));
      });
      socket.once(tls ? "secureConnect" : "connect", () => {
        clearTimeout(timer);
        // Sent first and in order, before any command of the adapter's own.
        const hello: Promise<Reply>[] = [];
        if (password) hello.push(send(link, user ? ["AUTH", user, password] : ["AUTH", password]));
        if (db) hello.push(send(link, ["SELECT", String(db)]));
        Promise.all(hello).then(
          () => resolve(link),
          (e) => {
            drop(link, "The store refused the connection.");
            reject(e instanceof Error ? e : new Error("The store is not reachable."));
          },
        );
      });
    });
  }

  /** The live connection, opened when there is none. After a failed attempt the next one waits a second. */
  async function connection(): Promise<Link> {
    for (;;) {
      if (closed) throw new Error("The store is closed.");
      const seen = current;
      if (!seen) break;
      const link = await seen.catch(() => null);
      if (link && !link.dead) return link;
      if (current === seen) current = null;
    }
    if (Date.now() - failedAt < RETRY_MS) throw new Error("The store is not reachable.");
    // From here to `current = attempt` nothing waits: however many commands arrive together, one connection is opened.
    const attempt = open();
    current = attempt;
    attempt.then(
      (link) => (live = link),
      () => {
        if (current === attempt) current = null;
        failedAt = Date.now();
      },
    );
    return attempt;
  }

  const command = (...args: string[]): Promise<Reply> => (live && !live.dead ? send(live, args) : connection().then((link) => send(link, args)));

  // Asked once at start, so a wrong address or password shows before the first request.
  await command("PING");

  return {
    durable: true,
    kind: "redis",
    async get(key) {
      const r = await command("GET", key);
      return typeof r === "string" ? r : null;
    },
    async set(key, value, ttlMs) {
      await (ttlMs === undefined ? command("SET", key, value) : command("SET", key, value, "PX", String(Math.max(1, Math.ceil(ttlMs)))));
    },
    async add(key, value, ttlMs) {
      return (await command("SET", key, value, "PX", String(Math.max(1, Math.ceil(ttlMs))), "NX")) === "OK";
    },
    async delete(key) {
      await command("DEL", key);
    },
    async close() {
      closed = true;
      const link = await current?.catch(() => null);
      current = null;
      if (link) drop(link, "The store is closed.");
    },
  };
}
