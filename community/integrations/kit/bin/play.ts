// Plays BizPlug against a running adapter: connects, asks for units, a calendar and a signed quote, and shows what
// the adapter refuses. Every request is signed as BizPlug signs (stay/1 §2.2), with the development key the adapter
// made on its first `--dev` run, so the adapter checks these requests exactly as it will check BizPlug's.
//
//   node ../kit/bin/play.ts api_key=...                 from an adapter's folder, while `npm run dev` runs there
//   node bin/play.ts key=demo-key                       in the kit, against `npm run example`
//
//   [base_url]            default http://127.0.0.1:8787 (or ADAPTER_BASE_URL)
//   key=value ...         the listing's connect fields; leave out with --token
//   --token <token>       use a connection made earlier
//   --keys <folder>       where .dev/keys.json is (default: this folder)
//   --listing <id>        default: what the adapter says at its base_url
//   --unit <id>  --dates <in>:<out>
//   --book <method>       also call /v1/book (it makes a real request or hold; a hold is released again)
//   --hint off            do not print the connection token at the end
import { createPublicKey, verify } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { createCaller, loadPrivateKey, type Answer } from "../src/index.ts";

const argv = process.argv.slice(2);
const flags: Record<string, string> = {};
const fields: Record<string, string> = {};
let baseUrl = process.env.ADAPTER_BASE_URL?.trim() || "http://127.0.0.1:8787";
for (let i = 0; i < argv.length; i++) {
  const a = argv[i];
  if (a.startsWith("--")) flags[a.slice(2)] = argv[++i] ?? "";
  else if (/^https?:\/\//.test(a)) baseUrl = a;
  else if (a.includes("=")) fields[a.slice(0, a.indexOf("="))] = a.slice(a.indexOf("=") + 1);
  else stop(`Not understood: ${a}`);
}
baseUrl = baseUrl.replace(/\/+$/, "");

function stop(message: string): never {
  console.error(message);
  process.exit(1);
}
let failed = 0;
const ok = (line: string) => console.log(`  ok    ${line}`);
const no = (line: string) => (failed++, console.log(`  FAIL  ${line}`));
const said = (r: Answer) => `${r.status}${r.json?.error?.message ? `: ${r.json.error.message}` : ""}`;
const money = (minor: number, currency: string) => {
  const digits = new Intl.NumberFormat("en", { style: "currency", currency }).resolvedOptions().maximumFractionDigits ?? 2;
  return `${(minor / 10 ** digits).toFixed(digits)} ${currency}`;
};

const keysFile = join(resolve(flags.keys || "."), ".dev", "keys.json");
if (!existsSync(keysFile)) stop(`No ${keysFile}. Start the adapter with --dev in its folder first (npm run dev), or give that folder with --keys.`);
const devKey = loadPrivateKey(JSON.parse(readFileSync(keysFile, "utf8")).BIZPLUG_DEV_SIGNING_KEY, "BIZPLUG_DEV_SIGNING_KEY");

const info = await fetch(`${baseUrl}/`).then((r) => r.json() as Promise<{ adapter?: string }>).catch(() => stop(`Nothing answers at ${baseUrl}. Is the adapter running?`));
const listing = flags.listing || info.adapter || stop("The adapter did not say which listing it is: give --listing <id>.");
const bizplug = createCaller({ baseUrl, listing, key: devKey, kid: "bizplug-dev" });
console.log(`Playing BizPlug for ${baseUrl} (listing ${listing})\n`);

// ---------- the adapter's own key set ----------
const jwks = (await bizplug.browse("/.well-known/jwks.json")).json as { keys?: { kid?: string; x?: string }[] } | null;
if (jwks?.keys?.length) ok(`key set: ${jwks.keys.length} key at /.well-known/jwks.json`);
else no("no key set at /.well-known/jwks.json");

// ---------- connecting ----------
let token = flags.token || process.env.BIZPLUG_ADAPTER_TOKEN || "";
if (!token) {
  const unsigned = await bizplug.call("POST", "/v1/connect", { body: { fields }, signature: false });
  if (unsigned.status === 401) ok("a connect without BizPlug's signature is refused (401)");
  else no(`a connect without BizPlug's signature was answered ${unsigned.status}, not 401`);
  const r = await bizplug.call("POST", "/v1/connect", { body: { fields } });
  if (r.status !== 200 || typeof r.json?.connection_token !== "string") stop(`  FAIL  connect: ${said(r)}\n\nGive the listing's connect fields as key=value (the adapter's README lists them).`);
  token = r.json.connection_token;
  ok(`connect: "${r.json.label}". The token is ${token.length} characters: the connection itself, sealed. The adapter kept no copy of it.`);
}

// ---------- what the adapter must refuse ----------
const again = bizplug.signature("GET", "/v1/status");
const first = await bizplug.call("GET", "/v1/status", { token, signature: again });
const replay = await bizplug.call("GET", "/v1/status", { token, signature: again });
if (first.status === 200 && replay.status === 401) ok("the same signature a second time is refused (401)");
else if (first.status !== 200) no(`status: ${said(first)}`);
else no(`the same signature was accepted twice (${replay.status})`);
const other = `${token.slice(0, -6)}${token.slice(-6).split("").reverse().join("")}x`;
const wrong = await bizplug.call("GET", "/v1/status", { token: other });
if (wrong.status === 401) ok("a changed token is refused (401)");
else no(`a changed token was answered ${wrong.status}, not 401`);

// ---------- status, units, calendar ----------
const status = await bizplug.call("GET", "/v1/status", { token });
if (status.status === 200 && status.json?.ok === true) ok(`status: ${status.json.label}`);
else no(`status: ${status.status === 200 ? status.json?.label : said(status)}`);
const units = await bizplug.call("GET", "/v1/units", { token });
const list = (units.json?.units ?? []) as { id: string; name: string; max_guests: number }[];
if (units.status === 200 && list.length) ok(`units: ${list.length} (${list.slice(0, 3).map((u) => u.name).join(", ")}${list.length > 3 ? ", ..." : ""})`);
else no(`units: ${units.status === 200 ? "none" : said(units)}`);
const unit = flags.unit || list[0]?.id;
if (!unit) stop("\nNo unit to ask about.");

const DAY = 86_400_000;
const iso = (t: number) => new Date(t).toISOString().slice(0, 10);
const from = Date.now() + 42 * DAY;
const cal = await bizplug.call("GET", `/v1/calendar?unit=${encodeURIComponent(unit)}&from=${iso(from)}&to=${iso(from + 20 * DAY)}`, { token });
const days = (cal.json?.days ?? []) as { date: string; available: boolean; price?: number; min_nights?: number }[];
const open = days.filter((d) => d.available && d.price);
if (cal.status === 200 && days.length === 21) ok(`calendar ${unit}: ${open.length} of 21 days open${open.length ? `, from ${money(Math.min(...open.map((d) => d.price!)), cal.json.currency)} a night` : ""}`);
else no(`calendar ${unit}: ${cal.status === 200 ? `${days.length} days, 21 asked` : said(cal)}`);

// ---------- a quote, and its signature ----------
let stay = flags.dates ? { check_in: flags.dates.split(":")[0], check_out: flags.dates.split(":")[1] } : null;
if (!stay) {
  // The first run of open days long enough for the shortest stay.
  for (let i = 0; i < days.length && !stay; i++) {
    const n = Math.max(2, days[i].min_nights ?? 1);
    if (i + n <= days.length && days.slice(i, i + n).every((d) => d.available && d.price)) stay = { check_in: days[i].date, check_out: iso(Date.parse(days[i].date) + n * DAY) };
  }
  stay ??= { check_in: iso(from), check_out: iso(from + 2 * DAY) };
}
const guests = { adults: Math.min(2, list.find((u) => u.id === unit)?.max_guests ?? 2), children: 0 };
const quote = await bizplug.call("POST", "/v1/quote", { token, body: { unit, ...stay, ...guests } });
const envelope = quote.json?.offer as { offer: Record<string, any>; signature: { jws: string } } | undefined; // eslint-disable-line @typescript-eslint/no-explicit-any
let offerOk = false;
if (quote.status !== 200) no(`quote: ${said(quote)}`);
else if (quote.json.state === "unknown") no(`quote ${stay.check_in} to ${stay.check_out}: the adapter cannot say (${quote.json.reason ?? "no reason given"})`);
else if (envelope) {
  const [h, p, s] = envelope.signature.jws.split(".");
  const kid = JSON.parse(Buffer.from(h, "base64url").toString()).kid;
  const jwk = jwks?.keys?.find((k) => k.kid === kid);
  offerOk = Boolean(jwk) && verify(null, Buffer.from(`${h}.${p}`), createPublicKey({ key: { kty: "OKP", crv: "Ed25519", x: jwk!.x! }, format: "jwk" }), Buffer.from(s, "base64url"));
  const o = envelope.offer;
  if (!offerOk) no("quote: the offer's signature does not verify against the adapter's key set");
  else if (quote.json.state === "quoteable") ok(`quote ${unit}, ${stay.check_in} to ${stay.check_out}: ${money(o.price.agent_total, o.price.currency)}, signed and verified; pay by ${o.booking.checkout.join(" or ")}`);
  else ok(`quote ${unit}, ${stay.check_in} to ${stay.check_out}: not available (${o.availability?.reason ?? "no reason"}), signed and verified. Try --dates <in>:<out>.`);
}

// ---------- booking, only when asked ----------
if (flags.book) {
  if (quote.json?.state !== "quoteable" || !offerOk) no("book: no quote to book");
  else {
    const body = { method: flags.book, offer: envelope!.signature.jws, unit, ...stay, ...guests, guest: { name: "Test Guest", email: "guest@example.com" } };
    const book = await bizplug.call("POST", "/v1/book", { token, body });
    if (book.status !== 200) no(`book (${flags.book}): ${said(book)}`);
    else {
      ok(`book (${flags.book}): ${book.json.state}${book.json.id ? `, id ${book.json.id}` : ""}${book.json.url ? `, ${book.json.url}` : ""}`);
      const twice = await bizplug.call("POST", "/v1/book", { token, body });
      if (book.json.id && twice.json?.id === book.json.id) ok("the same quote booked again answers the same booking: one quote, one booking");
      else if (book.json.id) no(`the same quote booked again answered ${twice.status}${twice.json?.id ? ` with another id` : ""}`);
      if (book.json.state === "held") {
        const released = await bizplug.call("DELETE", `/v1/book/${book.json.id}`, { token });
        if (released.json?.state === "released") ok("the hold was released again");
        else no(`release: ${said(released)}`);
      }
    }
  }
}

console.log(`\n${failed ? `${failed} check${failed === 1 ? "" : "s"} failed.` : "Everything BizPlug needs answered."}`);
if (!flags.token && flags.hint !== "off") console.log(`\nThe connection token, for the conformance test (npx @bizplug/cli integration test ${baseUrl} --insecure-local --token <it>):\n${token}`);
process.exit(failed ? 1 : 0);
