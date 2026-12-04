/**
 * stay/1 over a fetch-style handler: Request in, Response out. The kit does what every adapter must do the same way
 * (the path under base_url, the body, BizPlug's signature, the connection token, the error format, answering before
 * BizPlug stops waiting); the adapter gives one function per call. server.ts runs the handler on node:http.
 */
import { AdapterError, bad } from "./errors.ts";
import type { Conn, Kit } from "./kit.ts";

export type Handler = (req: Request) => Promise<Response>;

const MAX_BODY = 64 * 1024;
/** BizPlug waits 8 seconds for a read call and 20 for connect and book: the adapter answers before that. */
export const READ_DEADLINE_MS = 7_500;
export const WRITE_DEADLINE_MS = 18_000;

export const json = (status: number, body: unknown, headers: Record<string, string> = {}) =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json; charset=utf-8", "cache-control": "no-store", ...headers } });

export const page = (status: number, message: string, headers: Record<string, string> = {}) =>
  new Response(message, { status, headers: { "content-type": "text/plain; charset=utf-8", "cache-control": "no-store", "x-content-type-options": "nosniff", ...headers } });

/** A text no longer than the contract allows for its field. */
export const cap = (s: string, max: number) => (s.length <= max ? s : `${s.slice(0, max - 1).trimEnd()}…`);

/**
 * One paragraph of plain text, as stay/1 wants a name or a description: tags and control characters taken out,
 * white space joined, cut at `max`. "" for anything that is not a text.
 */
export const plain = (v: unknown, max: number) => (typeof v === "string" ? cap(v.replace(/<\/?[a-zA-Z][^<>]*>/g, " ").replace(/[\u0000-\u001f\u007f]/g, " ").replace(/\s+/g, " ").trim(), max) : "");

export const errorResponse = (e: AdapterError) =>
  json(e.status, { error: { code: e.code, message: cap(e.message, 300) } }, e.retryAfter ? { "retry-after": String(e.retryAfter) } : {});

/** `work`, or a 503 when it has not answered in `ms`. The work itself goes on; only the answer stops waiting. */
export function within<T>(ms: number, work: Promise<T>): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => reject(new AdapterError("upstream_unavailable", "The adapter could not answer in time; try again.", 5)), ms);
    work.then(
      (v) => (clearTimeout(timer), resolve(v)),
      (e) => (clearTimeout(timer), reject(e)),
    );
  });
}

export type StayAdapter<T extends object> = {
  /** stay/1 §10 `fields`: POST /v1/connect. Leave out when the adapter connects with a sign-in instead. */
  connect?: (body: Record<string, unknown>) => Promise<Response>;
  /** stay/1 §10 `redirect`, last step: POST /v1/connect/token. */
  connectToken?: (body: Record<string, unknown>) => Promise<Response>;
  /** After DELETE /v1/connect: forget what this process and the store remember about the connection. */
  disconnected?: (conn: Conn<T>) => void | Promise<void>;
  status: (conn: Conn<T>) => Promise<Response>;
  units: (conn: Conn<T>) => Promise<Response>;
  calendar: (conn: Conn<T>, url: URL) => Promise<Response>;
  quote: (conn: Conn<T>, body: Record<string, unknown>) => Promise<Response>;
  book: (conn: Conn<T>, body: Record<string, unknown>) => Promise<Response>;
  /** GET /v1/book/{id}. Leave the three out when the adapter only gives booking links. */
  bookingState?: (conn: Conn<T>, id: string) => Promise<Response>;
  /** POST /v1/book/{id}/confirm. */
  confirm?: (conn: Conn<T>, id: string, body: Record<string, unknown>) => Promise<Response>;
  /** DELETE /v1/book/{id}. */
  release?: (conn: Conn<T>, id: string) => Promise<Response>;
  /** Pages of the adapter's own under base_url, outside /v1 (a sign-in's start and return). Null: not one of them. */
  pages?: (req: Request, url: URL, path: string) => Promise<Response | null>;
  /** A last look at where a /go link forwards to, when the guest opens it. Absent: any https address the adapter sealed. */
  mayForward?: (target: URL) => boolean;
  /** How long an answer may take (ms). Defaults: 7.5 s for reads, 18 s for connect and book. */
  deadlines?: { read: number; write: number };
};

export function createStayApp<T extends object>(kit: Kit<T>, adapter: StayAdapter<T>): Handler {
  const { cfg } = kit;
  const basePath = cfg.baseUrl.pathname.replace(/\/$/, "");
  const readDeadline = adapter.deadlines?.read ?? READ_DEADLINE_MS;
  const writeDeadline = adapter.deadlines?.write ?? WRITE_DEADLINE_MS;
  const notFound = () => new AdapterError("not_found", "Not a stay/1 call.");

  /** Only ever to an address this adapter sealed into the link itself; nothing in the request decides it. */
  async function goTo(id: string): Promise<Response> {
    const gone = () => page(404, "This booking link has expired. Ask for the price again.");
    const link = kit.links.open(id);
    if (!link) return gone();
    let target: URL;
    try {
      target = new URL(link.target);
    } catch {
      return gone();
    }
    if (target.protocol !== "https:" || target.username || target.password || target.port || (adapter.mayForward && !adapter.mayForward(target))) return gone();
    // A business that disconnected has its links end with the connection.
    let revoked: boolean;
    try {
      revoked = await kit.revoked(link.connectionId);
    } catch {
      return page(503, "This booking link cannot be opened right now. Try again in a moment.", { "retry-after": "5" });
    }
    if (revoked) return gone();
    return new Response(null, { status: 302, headers: { location: target.toString(), "cache-control": "no-store", "referrer-policy": "no-referrer" } });
  }

  return async function handle(req: Request): Promise<Response> {
    try {
      const incoming = new URL(req.url);
      // Only a plain path: "//host/..." would be read as another host, and is nobody's stay/1 call.
      if (!incoming.pathname.startsWith("/") || incoming.pathname.includes("//") || incoming.pathname.includes("\\")) throw notFound();
      // The URL BizPlug called: this adapter's public origin, with the path and query as received.
      const url = new URL(cfg.baseUrl.origin + incoming.pathname + incoming.search);
      // Only under base_url's path: other adapters may share the host.
      const inBase = !basePath || url.pathname === basePath || url.pathname.startsWith(`${basePath}/`);
      if (!inBase) throw notFound();
      const path = url.pathname.slice(basePath.length) || "/";
      const m = req.method;
      if (m === "GET" && path === "/.well-known/jwks.json") return json(200, { keys: [cfg.publicKey] }, { "cache-control": "public, max-age=3600" });
      const go = /^\/go\/([A-Za-z0-9_-]{40,4000})$/.exec(path);
      if (m === "GET" && go) return await goTo(go[1]);
      // What answers here, for whoever opens the address: no secret, nothing about a business.
      if (m === "GET" && path === "/") return json(200, { adapter: cfg.listingId, contract: "stay/1", jwks_url: `${kit.base}/.well-known/jwks.json` }, { "cache-control": "public, max-age=300" });
      if (m === "GET" && adapter.pages && !path.startsWith("/v1/")) {
        const own = await adapter.pages(req, url, path);
        if (own) return own;
      }
      if (!path.startsWith("/v1/")) throw notFound();

      const raw = m === "GET" || m === "DELETE" ? Buffer.alloc(0) : Buffer.from(await req.arrayBuffer());
      if (raw.length > MAX_BODY) throw bad("The body is too large.");
      let body: Record<string, unknown> = {};
      if (raw.length) {
        try {
          body = JSON.parse(raw.toString("utf8"));
        } catch {
          throw bad("The body must be JSON.");
        }
        if (!body || typeof body !== "object" || Array.isArray(body)) throw bad("The body must be a JSON object.");
      }
      // stay/1 §2.2 demands the signature on connect and book. On the read calls it is on unless switched off.
      const signed = path.startsWith("/v1/connect") || path.startsWith("/v1/book");
      if (signed || cfg.requireSignedReads) await kit.signatures.verify(m, url, req.headers.get("bizplug-signature"), raw);

      if (path === "/v1/connect" && m === "POST") {
        if (!adapter.connect) throw new AdapterError("not_found", "This adapter connects with a sign-in, not a form.");
        return await within(writeDeadline, adapter.connect(body));
      }
      if (path === "/v1/connect/token" && m === "POST") {
        if (!adapter.connectToken) throw new AdapterError("not_found", "This adapter connects with a form, not a redirect.");
        return await within(writeDeadline, adapter.connectToken(body));
      }
      const conn = await kit.connection(req);
      if (path === "/v1/connect" && m === "DELETE") {
        await kit.revoke(conn.id);
        await adapter.disconnected?.(conn);
        return json(200, { ok: true });
      }
      if (path === "/v1/status" && m === "GET") return await within(readDeadline, adapter.status(conn));
      if (path === "/v1/units" && m === "GET") return await within(readDeadline, adapter.units(conn));
      if (path === "/v1/calendar" && m === "GET") return await within(readDeadline, adapter.calendar(conn, url));
      if (path === "/v1/quote" && m === "POST") return await within(readDeadline, adapter.quote(conn, body));
      if (path === "/v1/book" && m === "POST") return await within(writeDeadline, adapter.book(conn, body));
      const one = /^\/v1\/book\/([A-Za-z0-9_-]{1,128})(\/confirm)?$/.exec(path);
      if (one && !one[2] && m === "GET" && adapter.bookingState) return await within(readDeadline, adapter.bookingState(conn, one[1]));
      if (one && !one[2] && m === "DELETE" && adapter.release) return await within(writeDeadline, adapter.release(conn, one[1]));
      if (one && one[2] && m === "POST" && adapter.confirm) return await within(writeDeadline, adapter.confirm(conn, one[1], body));
      throw notFound();
    } catch (e) {
      if (e instanceof AdapterError) return errorResponse(e);
      // Never the error's text: it may carry one of the booking system's answers, with a guest's details in it.
      console.error(`${cfg.name}: unexpected error`, e instanceof Error ? e.name : typeof e);
      return errorResponse(new AdapterError("upstream_unavailable", "The adapter could not answer."));
    }
  };
}
