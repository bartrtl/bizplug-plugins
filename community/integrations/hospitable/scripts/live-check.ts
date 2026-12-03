// A live check of this adapter against a real Hospitable account, for the points the README lists as unverified.
//
//   node scripts/live-check.ts                      asks for a Personal Access Token at a hidden prompt
//   PROPERTY_ID=<uuid> node scripts/live-check.ts   tests that property instead of the first listed one
//   LIVE_TEST_FAKE=1 HOSPITABLE_TOKEN=pat-good node scripts/live-check.ts   checks the script itself, no Hospitable
//
// The token is never printed or stored. The report (scripts/live-report.json) holds no token.
// It reads properties and calendars and asks for quotes. It creates no reservation and sends no guest details.
import { spawn } from "node:child_process";
import { generateKeyPairSync, randomBytes } from "node:crypto";
import { existsSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { createApp } from "../src/app.ts";
import { loadConfig } from "../src/config.ts";
import { MemoryStore } from "../src/store.ts";

const API = "https://public.api.hospitable.com/v2";
const OUT = new URL("./live-report.json", import.meta.url).pathname;
/** BizPlug's site repository, for its conformance CLI. Skipped when it is not there. */
const BIZPLUG = process.env.BIZPLUG_REPO ?? new URL("../../biz-plug", import.meta.url).pathname;
const PORT = 8791;

function hidden(question: string): Promise<string> {
  return new Promise((resolve) => {
    process.stdout.write(question);
    const stdin = process.stdin;
    let value = "";
    if (stdin.isTTY) stdin.setRawMode(true);
    stdin.resume();
    stdin.setEncoding("utf8");
    const onData = (chunk: string) => {
      for (const ch of chunk) {
        if (ch === "\r" || ch === "\n" || ch === "\u0004") {
          if (stdin.isTTY) stdin.setRawMode(false);
          stdin.pause();
          stdin.off("data", onData);
          process.stdout.write("\n");
          return resolve(value.trim());
        }
        if (ch === "\u0003") process.exit(1);
        if (ch === "\u007f") value = value.slice(0, -1);
        else value += ch;
      }
    };
    stdin.on("data", onData);
  });
}

let connection = "";
if (process.env.LIVE_TEST_FAKE) {
  const { fakeHospitable } = await import("../test/helpers.ts");
  const taken = { reason: "RESERVED", source_type: "RESERVATION", source: "Airbnb", available: false };
  const open = { reason: "AVAILABLE", source_type: null, source: null, available: true };
  const fake = fakeHospitable({
    days: (date: string) => ({ date, day: "MONDAY", min_stay: 2, note: null, status: Number(date.slice(8)) % 9 === 0 ? taken : open, price: { amount: 12000, formatted: "$120.00", currency: "USD" }, closed_for_checkin: false, closed_for_checkout: false, reservation_id: null, reservation_code: null }),
  });
  const real = globalThis.fetch;
  globalThis.fetch = ((url: any, init: any) => (String(url).startsWith("http://127.0.0.1") ? real(url, init) : fake.fetch(String(url), { method: init?.method ?? "GET", body: init?.body, headers: init?.headers }))) as never;
}
// Without a keyboard (started from another program), macOS asks in a window of its own; the answer goes to this process only.
if (!process.env.HOSPITABLE_TOKEN?.trim() && !process.stdin.isTTY) {
  if (process.platform !== "darwin") {
    console.error("This needs a terminal window to ask for the token: run it in a terminal, not through another program.");
    process.exit(1);
  }
  const { execFileSync } = await import("node:child_process");
  try {
    console.log("Asking for the token in a window (it may open behind this one)...");
    const ask = 'text returned of (display dialog "Hospitable Personal Access Token (not stored)" default answer "" with hidden answer with title "BizPlug Hospitable live check")';
    process.env.HOSPITABLE_TOKEN = execFileSync("osascript", ["-e", ask], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim();
  } catch {
    console.error("No token given.");
    process.exit(1);
  }
}
const PAT = process.env.HOSPITABLE_TOKEN?.trim() ||(await hidden("Hospitable Personal Access Token (hidden, not stored): "));
if (!PAT) {
  console.error("No token given.");
  process.exit(1);
}

const report: Record<string, unknown> = { at: new Date().toISOString(), node: process.version };
const iso = (n: number) => new Date(n * 86_400_000).toISOString().slice(0, 10);
const today = Math.floor(Date.now() / 86_400_000);
const HEADERS = /^(retry-after|x-ratelimit|ratelimit|content-type|date$)/i;

/** A value's structure with its scalars replaced by their type, so no content is copied. */
function shape(v: unknown, depth = 0): unknown {
  if (v === null) return "null";
  if (Array.isArray(v)) return v.length ? [shape(v[0], depth + 1), `(${v.length} entries)`] : [];
  if (typeof v === "object") return depth > 5 ? "object" : Object.fromEntries(Object.entries(v as object).map(([k, x]) => [k, shape(x, depth + 1)]));
  return typeof v;
}
/** An address with every long id replaced, keeping its host and form. */
const maskUrl = (u: unknown) => (typeof u === "string" ? u.replace(/[0-9a-f]{8}-[0-9a-f-]{27,}/gi, "<uuid>").replace(/[A-Za-z0-9_-]{20,}/g, "<id>") : u);

async function raw(method: string, path: string, body?: unknown, token = PAT) {
  const started = Date.now();
  try {
    const res = await fetch(`${API}${path}`, {
      method,
      headers: { authorization: `Bearer ${token}`, accept: "application/json", ...(body === undefined ? {} : { "content-type": "application/json" }) },
      body: body === undefined ? undefined : JSON.stringify(body),
      signal: AbortSignal.timeout(20_000),
    });
    const text = await res.text();
    let json: any = null;
    try {
      json = JSON.parse(text);
    } catch {}
    const headers = Object.fromEntries([...res.headers].filter(([k]) => HEADERS.test(k)));
    return { status: res.status, ms: Date.now() - started, headers, json, text: json ? undefined : text.slice(0, 500) };
  } catch (e) {
    return { status: 0, ms: Date.now() - started, headers: {}, json: null as any, text: `request failed: ${(e as Error).message}` };
  }
}
type Raw = Awaited<ReturnType<typeof raw>>;
const refusal = (r: Raw) => ({ status: r.status, ms: r.ms, headers: r.headers, body: r.json ?? r.text });

// ---------------------------------------------------------------- 1. properties
console.log("1/6 properties");
const props = await raw("GET", "/properties?per_page=100&page=1");
const list: any[] = Array.isArray(props.json?.data) ? props.json.data : [];
report.properties = {
  status: props.status,
  ms: props.ms,
  headers: props.headers,
  meta: props.json?.meta,
  error: props.status === 200 ? undefined : (props.json ?? props.text),
  count: list.length,
  firstShape: shape(list[0]),
  each: list.map((p) => ({
    id: p.id,
    idIsUuid: /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(String(p.id)),
    name: p.public_name ?? p.name,
    listed: p.listed,
    capacity: p.capacity,
    currency: p.currency,
    timezone: p.timezone,
    checkIn: p["check-in"] ?? p.check_in ?? p.checkin,
    checkOut: p["check-out"] ?? p.check_out ?? p.checkout,
    calendarRestricted: p.calendar_restricted,
    parentChild: p.parent_child ? shape(p.parent_child) : p.parent_child,
    parentChildType: p.parent_child?.type,
    houseRules: p.house_rules,
    propertyType: p.property_type,
  })),
};
report.badToken = refusal(await raw("GET", "/properties?per_page=1&page=1", undefined, "not-a-real-token-for-this-test"));

const wanted = process.env.PROPERTY_ID;
const prop = wanted ? list.find((p) => String(p.id).toLowerCase() === wanted.toLowerCase()) : (list.find((p) => p.listed === true && p.capacity?.max) ?? list[0]);
if (!prop) {
  report.stopped = "No property to test with.";
  finish();
}
const id = prop.id as string;
const max = Number(prop.capacity?.max) || 2;
report.property = { id, name: prop.public_name ?? prop.name, max };

// ---------------------------------------------------------------- 2. calendar
console.log("2/6 calendar");
const compact = (d: any) => ({
  date: d.date,
  available: d.status?.available,
  reason: d.status?.reason,
  sourceType: d.status?.source_type,
  minStay: d.min_stay,
  closedIn: d.closed_for_checkin,
  closedOut: d.closed_for_checkout,
  price: d.price?.amount,
  currency: d.price?.currency,
  reserved: Boolean(d.reservation_id),
});
async function calendar(from: number, to: number) {
  const r = await raw("GET", `/properties/${encodeURIComponent(id)}/calendar?start_date=${iso(from)}&end_date=${iso(to)}`);
  const days: any[] = Array.isArray(r.json?.data?.days) ? r.json.data.days : [];
  const got = new Set(days.map((d) => d.date));
  const missing: string[] = [];
  for (let n = from; n <= to; n++) if (!got.has(iso(n))) missing.push(iso(n));
  return { r, days, missing };
}
const failed = (r: Raw) => (r.status === 200 ? undefined : (r.json ?? r.text));
const c62 = await calendar(today, today + 61);
report.calendar62 = {
  status: c62.r.status,
  ms: c62.r.ms,
  headers: c62.r.headers,
  asked: 62,
  answered: c62.days.length,
  missing: c62.missing,
  envelope: shape({ ...c62.r.json?.data, days: undefined }),
  dayShape: shape(c62.days[0]),
  firstDayFormattedPrice: c62.days[0]?.price?.formatted,
  days: c62.days.map(compact),
  error: failed(c62.r),
};
const c365 = await calendar(today, today + 364);
report.calendar365 = { status: c365.r.status, ms: c365.r.ms, asked: 365, answered: c365.days.length, first: c365.days[0]?.date, last: c365.days.at(-1)?.date, missingCount: c365.missing.length, error: failed(c365.r) };
const cPast = await calendar(today - 5, today);
report.calendarPast = { status: cPast.r.status, asked: 6, answered: cPast.days.length, days: cPast.days.map(compact), error: failed(cPast.r) };
report.clock = { utcToday: iso(today), propertyTimezone: prop.timezone, localNow: new Date().toString() };

// ---------------------------------------------------------------- 3. quotes
const days = c62.days;
const at = (i: number) => days[i];
const free = (i: number) => at(i)?.status?.available === true;
let good: { i: number; n: number } | null = null;
for (let i = 7; i < days.length - 1 && !good; i++) {
  const n = Math.max(Number(at(i)?.min_stay) || 1, 2);
  if (i + n >= days.length) break;
  let ok = !at(i).closed_for_checkin && !at(i + n)?.closed_for_checkout;
  for (let k = i; k < i + n && ok; k++) ok = free(k);
  if (ok) good = { i, n };
}
const takenAt = days.findIndex((d, i) => i >= 3 && d.status?.available === false && i + 2 < days.length);
const quoteBody = (from: string, to: string, adults: number, children = 0) => ({ checkin_date: from, checkout_date: to, guests: { adults, children } });
const amountOf = (v: any): number | null => (Array.isArray(v) ? (v.length === 1 ? Number(v[0]?.amount) : null) : v && typeof v === "object" ? Number(v.amount) : null);
const lines = (v: any) => (Array.isArray(v) ? v.map((x) => ({ label: x?.label, category: x?.category, amount: x?.amount, formatted: x?.formatted })) : v);
function quoteSummary(r: Raw) {
  const d = r.json?.data;
  if (r.status < 200 || r.status > 299 || !d) return refusal(r);
  const f = d.financials ?? {};
  const t = f.totals ?? {};
  const sum = (v: any) => (Array.isArray(v) ? v.reduce((a, x) => a + (Number(x?.amount) || 0), 0) : 0);
  const sub = amountOf(t.sub_total);
  const fees = amountOf(t.total_fees);
  const total = amountOf(t.total);
  const known = ["quote_id", "booking_url", "currency", "financials"];
  return {
    status: r.status,
    ms: r.ms,
    headers: r.headers,
    shape: shape(d),
    currency: d.currency,
    quoteIdForm: maskUrl(d.quote_id),
    bookingUrl: maskUrl(d.booking_url),
    bookingHost: typeof d.booking_url === "string" ? new URL(d.booking_url).host : null,
    other: Object.fromEntries(Object.entries(d).filter(([k]) => !known.includes(k)).map(([k, v]) => [k, typeof v === "string" ? maskUrl(v) : v])),
    totalsAreLists: { sub_total: Array.isArray(t.sub_total), total_fees: Array.isArray(t.total_fees), total: Array.isArray(t.total), total_without_taxes: Array.isArray(t.total_without_taxes) },
    totals: { sub_total: lines(t.sub_total), total_fees: lines(t.total_fees), total: lines(t.total), total_without_taxes: lines(t.total_without_taxes) },
    financialKeys: Object.keys(f),
    accommodation: lines(f.accommodation ?? f.accommodations),
    fees: lines(f.fees),
    taxes: lines(f.taxes),
    discounts: lines(f.discounts),
    sumCheck: { sub, fees, discounts: sum(f.discounts), taxes: sum(f.taxes), total, adapterRule: sub !== null && fees !== null && total !== null ? sub + fees + sum(f.discounts) + sum(f.taxes) === total : null, feeLinesEqualTotalFees: fees !== null ? sum(f.fees) === fees : null },
  };
}

console.log("3/6 quotes");
const quotes: Record<string, unknown> = {};
report.quotes = quotes;
report.stays = { good: good ? { from: days[good.i].date, to: days[good.i + good.n].date, nights: good.n, arrivalMinStay: days[good.i].min_stay } : null, taken: takenAt >= 0 ? days[takenAt].date : null };
const ask = (from: string, to: string, adults: number, children = 0) => raw("POST", `/properties/${id}/quote`, quoteBody(from, to, adults, children));
if (good) {
  const from = days[good.i].date;
  const to = days[good.i + good.n].date;
  const adults = Math.min(2, max);
  const first = await ask(from, to, adults);
  quotes.good = quoteSummary(first);
  const nightly = days.slice(good.i, good.i + good.n).map((d) => d.price?.amount);
  quotes.goodNightlyFromCalendar = { nightly, sum: nightly.reduce((a: number, x: any) => a + (Number(x) || 0), 0), calendarCurrency: days[good.i].price?.currency };
  const again = await ask(from, to, adults);
  quotes.sameAgain = {
    status: again.status,
    sameQuoteId: first.json?.data?.quote_id === again.json?.data?.quote_id,
    sameBookingUrl: first.json?.data?.booking_url === again.json?.data?.booking_url,
    sameTotal: JSON.stringify(first.json?.data?.financials?.totals?.total) === JSON.stringify(again.json?.data?.financials?.totals?.total),
  };
  if (max >= 3) quotes.withChild = quoteSummary(await ask(from, to, 2, 1));
  quotes.tooManyGuests = quoteSummary(await ask(from, to, max + 5));
  if ((Number(days[good.i].min_stay) || 1) > 1) quotes.underMinStay = quoteSummary(await ask(from, days[good.i + 1].date, adults));
  else quotes.underMinStay = "not tested: the arrival day's minimum stay is 1 night";
} else quotes.good = "not tested: no free stay of 2 nights or the minimum stay in the next 62 days";
if (takenAt >= 0) quotes.takenNights = quoteSummary(await ask(days[takenAt].date, days[takenAt + 2].date, Math.min(2, max)));
else quotes.takenNights = "not tested: no taken night in the next 62 days";
quotes.past = quoteSummary(await ask(iso(today - 10), iso(today - 8), Math.min(2, max)));
quotes.unknownProperty = refusal(await raw("POST", `/properties/00000000-0000-4000-8000-000000000000/quote`, quoteBody(iso(today + 30), iso(today + 32), 2)));

// ---------------------------------------------------------------- 4. the adapter itself
console.log("4/6 the adapter, on this computer");
const key = generateKeyPairSync("ed25519").privateKey.export({ format: "pem", type: "pkcs8" }).toString();
const cfg = loadConfig({ ADAPTER_BASE_URL: `http://127.0.0.1:${PORT}`, ADAPTER_SIGNING_KEY: key, CONNECTION_SECRET_KEY: randomBytes(32).toString("base64"), ADAPTER_TEST_MODE: "on", ADAPTER_TEST_MODE_FORCE: "on" });
const handle = createApp({ cfg, store: new MemoryStore(), fetch: fetch as never });
/** Signed tokens shown as their header and payload. */
const decode = (v: unknown): unknown => {
  if (typeof v === "string" && /^[\w-]+\.[\w-]+\.[\w-]+$/.test(v) && v.length > 100) {
    try {
      const [h, p] = v.split(".");
      return { jws: { header: JSON.parse(Buffer.from(h, "base64url").toString()), payload: JSON.parse(Buffer.from(p, "base64url").toString()) } };
    } catch {
      return "<unreadable token>";
    }
  }
  if (Array.isArray(v)) return v.map(decode);
  if (v && typeof v === "object") return Object.fromEntries(Object.entries(v as object).map(([k, x]) => [k, decode(x)]));
  return v;
};
async function adapter(method: string, path: string, body?: unknown) {
  const started = Date.now();
  const res = await handle(
    new Request(`http://localhost${path}`, {
      method,
      headers: { "content-type": "application/json", "bizplug-signature": "test", ...(connection ? { authorization: `Bearer ${connection}` } : {}) },
      body: body === undefined ? undefined : JSON.stringify(body),
    }),
  );
  const text = await res.text();
  let json: any = null;
  try {
    json = JSON.parse(text);
  } catch {}
  return { status: res.status, ms: Date.now() - started, location: res.headers.get("location"), retryAfter: res.headers.get("retry-after"), json, text: json ? undefined : text.slice(0, 300) };
}
const shown = (r: Awaited<ReturnType<typeof adapter>>) => ({ status: r.status, ms: r.ms, retryAfter: r.retryAfter ?? undefined, body: decode(r.json) ?? r.text });
const a: Record<string, unknown> = {};
report.adapter = a;
const conn = await adapter("POST", "/v1/connect", { fields: { access_token: PAT, property_ids: wanted ?? "" } });
connection = conn.json?.connection_token ?? "";
a.connect = { status: conn.status, gotToken: Boolean(connection), body: connection ? { ...conn.json, connection_token: "<issued>" } : conn.json };
if (connection) {
  a.status = shown(await adapter("GET", "/v1/status"));
  const units = await adapter("GET", "/v1/units");
  a.units = shown(units);
  const unit = (units.json?.units ?? []).find((u: any) => String(u.id).toLowerCase() === String(id).toLowerCase())?.id ?? units.json?.units?.[0]?.id;
  a.unitTested = unit ?? null;
  if (unit) {
    a.calendar = shown(await adapter("GET", `/v1/calendar?unit=${encodeURIComponent(unit)}&from=${iso(today)}&to=${iso(today + 30)}`));
    const q = (from: string, to: string, adults: number, children = 0) => adapter("POST", "/v1/quote", { unit, check_in: from, check_out: to, adults, children });
    if (good) {
      const from = days[good.i].date;
      const to = days[good.i + good.n].date;
      const adults = Math.min(2, max);
      const offer = await q(from, to, adults);
      a.quoteGood = shown(offer);
      const jws = offer.json?.offer?.signature?.jws;
      if (typeof jws === "string") {
        const booked = await adapter("POST", "/v1/book", { unit, check_in: from, check_out: to, adults, children: 0, method: "partner_link", offer: jws });
        a.book = shown(booked);
        const payload = JSON.parse(Buffer.from(jws.split(".")[1], "base64url").toString());
        const go = payload?.booking?.direct_booking_url ?? booked.json?.url;
        if (typeof go === "string") {
          const forwarded = await adapter("GET", new URL(go).pathname);
          a.go = { status: forwarded.status, forwardsTo: maskUrl(forwarded.location), body: forwarded.json ?? forwarded.text };
        }
      }
      if ((Number(days[good.i].min_stay) || 1) > 1) a.quoteUnderMinStay = shown(await q(from, days[good.i + 1].date, adults));
      a.quoteTooManyGuests = shown(await q(from, to, max + 5));
    }
    if (takenAt >= 0) a.quoteTakenNights = shown(await q(days[takenAt].date, days[takenAt + 2].date, Math.min(2, max)));
  }
}

// ---------------------------------------------------------------- 5. BizPlug's own conformance run
console.log("5/6 BizPlug's conformance run");
if (!connection) report.conformance = "not run: the adapter did not connect";
else if (!existsSync(`${BIZPLUG}/packages/cli/src/index.ts`)) report.conformance = `not run: BizPlug's repository is not at ${BIZPLUG} (set BIZPLUG_REPO)`;
else {
  const server = createServer(async (req, res) => {
    try {
      const chunks: Buffer[] = [];
      for await (const c of req) chunks.push(c as Buffer);
      const headers = new Headers();
      for (const [k, v] of Object.entries(req.headers)) if (typeof v === "string") headers.set(k, v);
      const b = chunks.length && req.method !== "GET" ? Buffer.concat(chunks) : undefined;
      const out = await handle(new Request(`http://localhost${req.url}`, { method: req.method, headers, body: b }));
      res.writeHead(out.status, Object.fromEntries(out.headers));
      res.end(Buffer.from(await out.arrayBuffer()));
    } catch (e) {
      res.writeHead(500);
      res.end(String(e));
    }
  });
  await new Promise<void>((ok) => server.listen(PORT, "127.0.0.1", ok));
  const args = ["exec", "tsx", "packages/cli/src/index.ts", "integration", "test", `http://127.0.0.1:${PORT}`, "--insecure-local", "--token", connection];
  if (a.unitTested) args.push("--unit", String(a.unitTested));
  if (good) args.push("--dates", `${days[good.i].date}:${days[good.i + good.n].date}`);
  report.conformance = await new Promise((resolve) => {
    let out = "";
    const child = spawn("pnpm", args, { cwd: BIZPLUG, env: { ...process.env, NO_COLOR: "1" } });
    child.stdout.on("data", (d) => (out += d));
    child.stderr.on("data", (d) => (out += d));
    const timer = setTimeout(() => child.kill(), 120_000);
    child.on("error", (e) => resolve({ error: e.message }));
    child.on("close", (code) => {
      clearTimeout(timer);
      resolve({ exit: code, output: out.split("\n").filter((l) => !l.includes('"pnpm" field')) });
    });
  });
  server.close();
}

finish();

function finish(): never {
  console.log("6/6 writing the report");
  let text = JSON.stringify(report, null, 2);
  text = text.split(PAT).join("<the token>");
  if (connection) text = text.split(connection).join("<connection token>");
  writeFileSync(OUT, text);
  console.log(`\nDone. The report is at:\n${OUT}\nIt holds no token.`);
  process.exit(0);
}
