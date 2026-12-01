/** Runs the adapter on node:http. `npm start`; PORT (default 8787). */
import { createServer } from "node:http";
import { createApp } from "./app.ts";
import { loadConfig } from "./config.ts";
import { MongoStore } from "./mongo-store.ts";
import { MemoryStore, type Store } from "./store.ts";

const cfg = loadConfig();
let store: Store;
if (process.env.MONGODB_URI) store = new MongoStore(process.env.MONGODB_URI, process.env.MONGODB_DB || undefined);
else if (process.env.NODE_ENV === "production") throw new Error("MONGODB_URI is required in production: connections must survive a restart.");
else {
  console.warn("bizplug-guesty: no MONGODB_URI, keeping connections in memory (development only).");
  store = new MemoryStore();
}
const handle = createApp({ cfg, store, fetch: (url, init) => fetch(url, init) });
const MAX = 1024 * 1024;

createServer(async (req, res) => {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const c of req) {
    size += (c as Buffer).length;
    if (size > MAX) {
      res.writeHead(413, { "content-type": "application/json" }).end(JSON.stringify({ error: { code: "invalid_request", message: "The body is too large." } }));
      return;
    }
    chunks.push(c as Buffer);
  }
  const headers = new Headers();
  for (const [k, v] of Object.entries(req.headers)) if (typeof v === "string") headers.set(k, v);
  const body = chunks.length && req.method !== "GET" && req.method !== "HEAD" ? Buffer.concat(chunks) : undefined;
  const response = await handle(new Request(`http://localhost${req.url ?? "/"}`, { method: req.method, headers, body }));
  res.writeHead(response.status, Object.fromEntries(response.headers));
  res.end(Buffer.from(await response.arrayBuffer()));
}).listen(Number(process.env.PORT) || 8787, () => console.log(`bizplug-guesty listening on ${process.env.PORT || 8787} as ${cfg.baseUrl}`));
