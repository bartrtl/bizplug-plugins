/** Runs the adapter on node:http. `npm start`; PORT (default 8787). */
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { createApp } from "./app.ts";
import { loadConfig } from "./config.ts";
import { MongoStore } from "./mongo-store.ts";
import { MemoryStore, type Store } from "./store.ts";

const MAX = 1024 * 1024;
const METHODS = ["GET", "POST", "DELETE"];

const refuse = (res: ServerResponse, status: number, message: string) => {
  if (res.headersSent) return void res.destroy();
  res.writeHead(status, { "content-type": "application/json; charset=utf-8", connection: "close" }).end(JSON.stringify({ error: { code: status === 503 ? "upstream_unavailable" : status === 404 ? "not_found" : "invalid_request", message } }));
};

/** A node:http listener around a fetch-style handler. It never throws: a request that cannot be read is answered or dropped. */
export function listener(handle: (req: Request) => Promise<Response>) {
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
      // (Not req.destroyed: that is also true of a request that was read to its end.)
      if (res.destroyed || !req.complete) return void res.destroy();
      console.error("bizplug-guesty: request failed", e instanceof Error ? e.name : typeof e);
      refuse(res, e instanceof TypeError ? 400 : 503, e instanceof TypeError ? "The request could not be read." : "The adapter could not answer.");
    }
  };
}

/** The store for this environment. Only an adapter on localhost may keep its connections in memory. */
export function storeFor(env: Record<string, string | undefined>, baseUrl: URL): Store {
  const local = env.NODE_ENV !== "production" && ["localhost", "127.0.0.1"].includes(baseUrl.hostname);
  if (env.MONGODB_URI) return new MongoStore(env.MONGODB_URI, env.MONGODB_DB || undefined);
  if (!local) throw new Error("MONGODB_URI is required unless ADAPTER_BASE_URL is on localhost and NODE_ENV is not production: connections must survive a restart.");
  console.warn("bizplug-guesty: no MONGODB_URI, keeping connections in memory (development only).");
  return new MemoryStore();
}

if (import.meta.main) {
  const cfg = loadConfig();
  const store = storeFor(process.env, cfg.baseUrl);
  const handle = createApp({ cfg, store, fetch: (url, init) => fetch(url, init) });
  process.on("unhandledRejection", (e) => console.error("bizplug-guesty: unhandled rejection", e instanceof Error ? e.name : typeof e));
  createServer(listener(handle)).listen(Number(process.env.PORT) || 8787, () =>
    console.log(`bizplug-guesty listening on ${process.env.PORT || 8787} as ${cfg.baseUrl}`),
  );
}
