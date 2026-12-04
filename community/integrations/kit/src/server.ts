/**
 * Runs adapters on node:http. One adapter alone answers at ADAPTER_BASE_URL; several in one process answer each
 * under `<ADAPTER_BASE_URL>/<id>`, with one signing key, one secret key and one store between them (each adapter
 * derives its own keys from the secret and writes under its own prefix). PORT, default 8787.
 */
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { devEnv } from "./dev.ts";
import { openStore } from "./stores.ts";
import type { Handler } from "./app.ts";
import type { Env, KitConfig } from "./config.ts";
import type { FetchLike } from "./signature.ts";
import type { Kv } from "./store.ts";

const MAX = 1024 * 1024;
const METHODS = ["GET", "POST", "DELETE"];

const refuse = (res: ServerResponse, status: number, message: string) => {
  if (res.headersSent) return void res.destroy();
  res.writeHead(status, { "content-type": "application/json; charset=utf-8", connection: "close" }).end(JSON.stringify({ error: { code: status === 503 ? "upstream_unavailable" : status === 404 ? "not_found" : "invalid_request", message } }));
};

/** A node:http listener around a fetch-style handler. It never throws: a request that cannot be read is answered or dropped. */
export function listener(handle: Handler, name = "bizplug-adapter") {
  return async (req: IncomingMessage, res: ServerResponse) => {
    try {
      if (!METHODS.includes(req.method ?? "")) return refuse(res, 405, "stay/1 uses GET, POST and DELETE.");
      // Only a path: an absolute address in the request line (a proxy request) is nobody's stay/1 call.
      if (!(req.url ?? "/").startsWith("/")) return refuse(res, 404, "Not a stay/1 call.");
      const chunks: Buffer[] = [];
      let size = 0;
      for await (const c of req) {
        size += (c as Buffer).length;
        if (size > MAX) return refuse(res, 413, "The body is too large.");
        chunks.push(c as Buffer);
      }
      const headers = new Headers();
      for (const [k, v] of Object.entries(req.headers)) if (typeof v === "string") headers.set(k, v);
      const body = chunks.length && req.method !== "GET" ? Buffer.concat(chunks) : undefined;
      const response = await handle(new Request(`http://localhost${req.url ?? "/"}`, { method: req.method, headers, body }));
      res.writeHead(response.status, Object.fromEntries(response.headers));
      res.end(Buffer.from(await response.arrayBuffer()));
    } catch (e) {
      // A client that hung up, or a request node cannot turn into a Request. Never the error's text.
      if (req.destroyed || res.destroyed) return void res.destroy();
      console.error(`${name}: request failed`, e instanceof Error ? e.name : typeof e);
      refuse(res, e instanceof TypeError ? 400 : 503, e instanceof TypeError ? "The request could not be read." : "The adapter could not answer.");
    }
  };
}

/** What an adapter's own code gives the server: its id, and how to build its handler from an environment and a store. */
export type AdapterModule = {
  /** The listing's id, and the path the adapter answers under when several share a process. */
  id: string;
  create: (env: Env, deps: { store: Kv; fetch?: FetchLike; now?: () => number }) => { handle: Handler; cfg: KitConfig; notes?: string[] };
};

/** Each adapter's handler under `/<its base path>`; anything else is nobody's. */
export function mount(apps: { cfg: KitConfig; handle: Handler }[]): Handler {
  const byPath = apps.map((a) => ({ path: a.cfg.baseUrl.pathname.replace(/\/$/, ""), handle: a.handle })).sort((a, b) => b.path.length - a.path.length);
  const index = JSON.stringify({ adapters: apps.map((a) => ({ id: a.cfg.listingId, base_url: a.cfg.baseUrl.toString().replace(/\/$/, ""), contract: "stay/1" })) });
  return async (req) => {
    const pathname = new URL(req.url).pathname;
    const app = byPath.find((a) => !a.path || pathname === a.path || pathname.startsWith(`${a.path}/`));
    if (app) return app.handle(req);
    if (req.method === "GET" && pathname === "/") return new Response(index, { status: 200, headers: { "content-type": "application/json; charset=utf-8", "cache-control": "public, max-age=300" } });
    return new Response(JSON.stringify({ error: { code: "not_found", message: "Not a stay/1 call." } }), { status: 404, headers: { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" } });
  };
}

export type Running = { server: Server; port: number; apps: { id: string; cfg: KitConfig; handle: Handler; notes?: string[] }[]; store: Kv; close: () => Promise<void> };

/**
 * Builds the adapters from the environment and listens. `--dev` on the command line (or ADAPTER_DEV=on) fills in
 * everything a try-out on localhost needs (dev.ts); without it every required variable must be set.
 */
export async function run(adapters: AdapterModule[], options: { env?: Env; argv?: string[]; port?: number; quiet?: boolean; fetch?: FetchLike; devDir?: string } = {}): Promise<Running> {
  const argv = options.argv ?? process.argv.slice(2);
  let env: Env = { ...(options.env ?? process.env) };
  const dev = argv.includes("--dev") || env.ADAPTER_DEV === "on";
  const port = options.port ?? (Number(env.PORT) || 8787);
  if (dev) env = devEnv(env, port, options.devDir);
  const log = options.quiet ? () => undefined : (line: string) => console.log(line);

  const wanted = (env.ADAPTERS ?? "").split(/[\s,]+/).filter(Boolean);
  const unknown = wanted.filter((id) => !adapters.some((a) => a.id === id));
  if (unknown.length) throw new Error(`ADAPTERS names ${unknown.join(", ")}, which this server does not have (${adapters.map((a) => a.id).join(", ")})`);
  const chosen = wanted.length ? adapters.filter((a) => wanted.includes(a.id)) : adapters;
  if (!chosen.length) throw new Error("No adapter to run.");

  const store = await openStore(env);
  const shared = adapters.length > 1;
  const root = (env.ADAPTER_BASE_URL ?? "").trim().replace(/\/+$/, "");
  let apps: Running["apps"];
  let server: Server;
  try {
    apps = chosen.map((a) => {
      // Several adapters: each under its own id, which is then also its listing id.
      const own: Env = shared ? { ...env, ADAPTER_BASE_URL: root ? `${root}/${a.id}` : "", LISTING_ID: a.id } : env;
      try {
        return { id: a.id, ...a.create(own, { store, ...(options.fetch ? { fetch: options.fetch } : {}) }) };
      } catch (e) {
        // Among several adapters, the one that would not start is named.
        throw shared && e instanceof Error ? new Error(`${a.id}: ${e.message}`) : e;
      }
    });
    const handle = apps.length === 1 && !shared ? apps[0].handle : mount(apps);
    server = createServer(listener(handle, apps.length === 1 ? apps[0].cfg.name : "bizplug-adapters"));
    // A caller that sends its request too slowly is let go: BizPlug sends a whole call at once, at most 1 MB.
    server.headersTimeout = 10_000;
    server.requestTimeout = 20_000;
    await new Promise<void>((ok, fail) => {
      server.once("error", fail);
      server.listen(port, env.HOST || (dev ? "127.0.0.1" : undefined), ok);
    });
  } catch (e) {
    // A start that fails leaves no connection to the store behind.
    await store.close?.().catch(() => undefined);
    throw e;
  }
  const listening = (server.address() as { port: number }).port;
  for (const a of apps) {
    log(`${a.cfg.name}: ${a.cfg.baseUrl} (port ${listening}); store: ${store.kind}; BizPlug's signature required on ${a.cfg.requireSignedReads ? "every call" : "connect and book"}${a.cfg.testMode ? "; TEST SIGNATURES ACCEPTED" : ""}`);
    if (a.cfg.bizplugKeys) log(`${a.cfg.name}: trusting the key set in BIZPLUG_KEYS_JSON, not BizPlug's own`);
    for (const note of a.notes ?? []) log(`${a.cfg.name}: ${note}`);
  }
  if (!store.durable) log("No STORE_URL: what is remembered between calls is kept in this process, and gone when it stops. Run one instance, or set STORE_URL (kit/README.md: The store).");
  if (dev) log("Development mode: keys from .dev/keys.json, made on first run. Never on a server.");

  const close = async () => {
    server.closeAllConnections();
    await new Promise((ok) => server.close(ok));
    await store.close?.();
  };
  return { server, port: listening, apps, store, close };
}

/** `run`, for an adapter's own server.ts: a start that fails says why in one line and exits; SIGTERM closes cleanly. */
export async function main(adapters: AdapterModule[]): Promise<void> {
  process.on("unhandledRejection", (e) => console.error("bizplug-adapter: unhandled rejection", e instanceof Error ? e.name : typeof e));
  try {
    const running = await run(adapters);
    const stop = () => void running.close().finally(() => process.exit(0));
    process.once("SIGTERM", stop);
    process.once("SIGINT", stop);
  } catch (e) {
    // A configuration message of this kit's own: it names variables, never their values.
    console.error(`bizplug-adapter: ${e instanceof Error ? e.message : "could not start"}`);
    process.exit(1);
  }
}
