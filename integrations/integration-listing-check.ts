/**
 * The check of an integration listing file (docs/partner-integrations.md §3): `community/integrations/<id>.json` in the public
 * plug-in repository (github.com/msg2ai/bizplug-plugins, open-source integrations) and `listings/<id>.json` in
 * github.com/msg2ai/bizplug-integrations (paid integrations, listings only). One function with no imports, because
 * its text is copied into each repository's own check and it must agree with what BizPlug reads.
 *
 * A listing describes an adapter that speaks one of BizPlug's contracts (`stay/1`, docs/stay-contract.md). It is
 * text that is shown, never code: no field is evaluated or rendered as HTML.
 */
export type IntegrationListingRules = {
  /** Which repository the file is in: `open` takes only open-source, free listings, `paid` only partner-billed ones. */
  repo: "open" | "paid";
  /** Contracts BizPlug serves, and the spans and capabilities each allows. */
  contracts: Record<string, { spans: string[]; capabilities: string[]; required: string[] }>;
  /** Ids already taken: listings in either repository, and BizPlug's own integration tiles (`ADDONS` ids in plugin-addons.ts). */
  takenIds: string[];
};

export const INTEGRATION_CONTRACTS: IntegrationListingRules["contracts"] = {
  "stay/1": { spans: ["nights"], capabilities: ["units", "calendar", "quote", "book"], required: ["units", "calendar", "quote"] },
};

const CHECKOUT = ["partner_link", "bizplug_checkout", "host_confirms"];
const FIELD_TYPES = ["text", "url", "select", "secret"];
const KEYS = ["schema", "id", "kind", "name", "summary", "partner", "contract", "systems", "spans", "capabilities", "base_url", "jwks_url", "checkout", "booking_hosts", "connect", "pricing", "source", "license", "docs_url", "logo", "countries", "added"];
const ID = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;
const HOST = /^(?=.{1,253}$)(?:(?!-)[a-z0-9-]{1,63}(?<!-)\.)+[a-z]{2,63}$/;
const EMAIL = /^[^\s@<>]+@[^\s@<>]+\.[a-z]{2,63}$/i;
const SPDX = /^[A-Za-z0-9.+-]{2,40}(?: (?:OR|AND) [A-Za-z0-9.+-]{2,40})*$/;
const DATE = /^\d{4}-\d{2}-\d{2}$/;
/** Words a listing may not use about itself: a claim of endorsement must be true, and review is where it is shown. */
const CLAIMS = /\b(official|certified|endorsed|approved by|partnered with|guaranteed?)\b/i;

/** An https URL with no user, password or port; `host` is its host name in lower case. */
function httpsUrl(v: unknown): { host: string; path: string; query: boolean } | null {
  if (typeof v !== "string" || v.length > 500) return null;
  let u: URL;
  try {
    u = new URL(v);
  } catch {
    return null;
  }
  if (u.protocol !== "https:" || u.username || u.password || u.port || !HOST.test(u.hostname)) return null;
  return { host: u.hostname, path: u.pathname, query: !!u.search || !!u.hash };
}

export function integrationListingProblems(l: Record<string, unknown>, rules: IntegrationListingRules, fileName?: string): string[] {
  const out: string[] = [];
  const bad = (field: string, msg: string) => out.push(`${field}: ${msg}`);
  if (!l || typeof l !== "object" || Array.isArray(l)) return ["file: must be a JSON object"];

  for (const k of Object.keys(l)) if (!KEYS.includes(k)) bad(k, "is not a listing field");

  const text = (field: string, v: unknown, max: number, required = true): string => {
    if (v === undefined && !required) return "";
    if (typeof v !== "string" || !v.trim()) {
      bad(field, "is required text");
      return "";
    }
    if (v.length > max) bad(field, `is longer than ${max} characters`);
    if (v.includes("<")) bad(field, "may not contain < (listings are plain text, never HTML)");
    if (/[\u0000-\u001f\u007f]/.test(v)) bad(field, "may not contain control characters or line breaks");
    return v;
  };
  const list = (field: string, v: unknown, allowed: string[] | null, min: number, max: number): string[] => {
    if (!Array.isArray(v) || v.some((x) => typeof x !== "string")) {
      bad(field, "must be a list of text");
      return [];
    }
    if (v.length < min) bad(field, `needs at least ${min}`);
    if (v.length > max) bad(field, `has more than ${max}`);
    if (new Set(v).size !== v.length) bad(field, "has a repeated value");
    if (allowed) for (const x of v) if (!allowed.includes(x)) bad(field, `"${x}" is not one of ${allowed.join(", ")}`);
    return v as string[];
  };

  if (l.schema !== "bizplug-integration/1") bad("schema", 'must be "bizplug-integration/1"');

  // Id: the file's name, unique, not a built-in tile's.
  const id = typeof l.id === "string" ? l.id : "";
  if (!ID.test(id) || id.length < 3 || id.length > 40) bad("id", "must be 3 to 40 lower-case letters, digits and single hyphens");
  if (fileName && id && fileName.replace(/^.*\//, "") !== `${id}.json`) bad("id", `must match the file name (${id}.json)`);
  if (id && rules.takenIds.includes(id)) bad("id", `"${id}" is already taken`);

  // Kind and repository.
  if (l.kind !== "open" && l.kind !== "paid") bad("kind", 'must be "open" or "paid"');
  else if (l.kind !== rules.repo)
    bad("kind", l.kind === "paid" ? "a paid listing belongs in msg2ai/bizplug-integrations" : "an open-source listing belongs in msg2ai/bizplug-plugins");

  const name = text("name", l.name, 60);
  const summary = text("summary", l.summary, 160);
  for (const [field, v] of [["name", name], ["summary", summary]] as const) if (CLAIMS.test(v)) bad(field, `may not claim to be ${CLAIMS.exec(v)![0].toLowerCase()} (say only what it does)`);

  // Partner.
  const partner = l.partner as Record<string, unknown> | undefined;
  if (!partner || typeof partner !== "object" || Array.isArray(partner)) bad("partner", "is required: name, url, support_email");
  else {
    for (const k of Object.keys(partner)) if (!["name", "url", "support_email", "github"].includes(k)) bad(`partner.${k}`, "is not a partner field");
    text("partner.name", partner.name, 80);
    if (!httpsUrl(partner.url)) bad("partner.url", "must be an https URL");
    if (typeof partner.support_email !== "string" || !EMAIL.test(partner.support_email)) bad("partner.support_email", "must be an email address");
    if (partner.github !== undefined) list("partner.github", partner.github, null, 1, 10).forEach((g) => /^[A-Za-z0-9-]{1,39}$/.test(g) || bad("partner.github", `"${g}" is not a GitHub user name`));
  }

  // Contract, spans, capabilities.
  const contract = typeof l.contract === "string" ? rules.contracts[l.contract] : undefined;
  if (!contract) bad("contract", `must be one of ${Object.keys(rules.contracts).join(", ")}`);
  const systems = list("systems", l.systems, null, 1, 10);
  for (const s of systems) text("systems", s, 40);
  if (contract) {
    list("spans", l.spans, contract.spans, 1, contract.spans.length);
    const caps = list("capabilities", l.capabilities, contract.capabilities, 1, contract.capabilities.length);
    for (const r of contract.required) if (!caps.includes(r)) bad("capabilities", `must include "${r}"`);
  }
  const caps = Array.isArray(l.capabilities) ? (l.capabilities as string[]) : [];

  // Where BizPlug calls, and the keys that sign the quotes.
  const base = httpsUrl(l.base_url);
  if (!base) bad("base_url", "must be an https URL with no port, user or password");
  else {
    if (base.query) bad("base_url", "may not have a query or fragment");
    if (base.path !== "/" && base.path.endsWith("/")) bad("base_url", "may not end with /");
  }
  const jwks = httpsUrl(l.jwks_url);
  if (!jwks) bad("jwks_url", "must be an https URL");
  else if (base && jwks.host !== base.host) bad("jwks_url", "must be on the same host as base_url");

  // Checkout.
  const checkout = list("checkout", l.checkout, CHECKOUT, 1, CHECKOUT.length);
  if ((checkout.includes("bizplug_checkout") || checkout.includes("host_confirms")) && !caps.includes("book")) bad("checkout", 'bizplug_checkout and host_confirms need the "book" capability');
  if (checkout.includes("partner_link")) {
    const hosts = list("booking_hosts", l.booking_hosts, null, 1, 5);
    for (const h of hosts) if (!HOST.test(h)) bad("booking_hosts", `"${h}" is not a host name`);
  } else if (l.booking_hosts !== undefined) bad("booking_hosts", "is only for partner_link");

  // Connect.
  const connect = l.connect as Record<string, unknown> | undefined;
  if (!connect || typeof connect !== "object" || Array.isArray(connect)) bad("connect", 'is required: { "kind": "redirect", "url" } or { "kind": "fields", "fields" }');
  else if (connect.kind === "redirect") {
    for (const k of Object.keys(connect)) if (!["kind", "url"].includes(k)) bad(`connect.${k}`, "is not a redirect field");
    if (!httpsUrl(connect.url)) bad("connect.url", "must be an https URL");
  } else if (connect.kind === "fields") {
    for (const k of Object.keys(connect)) if (!["kind", "fields"].includes(k)) bad(`connect.${k}`, "is not a fields field");
    const fields = connect.fields;
    if (!Array.isArray(fields) || fields.length < 1 || fields.length > 8) bad("connect.fields", "must list 1 to 8 fields");
    else {
      const keys = new Set<string>();
      fields.forEach((f: Record<string, unknown>, i: number) => {
        const at = `connect.fields[${i}]`;
        if (!f || typeof f !== "object") return bad(at, "must be an object");
        for (const k of Object.keys(f)) if (!["key", "label", "type", "help", "options", "required"].includes(k)) bad(`${at}.${k}`, "is not a field property");
        if (typeof f.key !== "string" || !/^[a-z][a-z0-9_]{0,39}$/.test(f.key)) bad(`${at}.key`, "must be lower-case letters, digits and _");
        else if (keys.has(f.key)) bad(`${at}.key`, "is repeated");
        else keys.add(f.key);
        text(`${at}.label`, f.label, 60);
        text(`${at}.help`, f.help, 200, false);
        if (!FIELD_TYPES.includes(f.type as string)) bad(`${at}.type`, `must be one of ${FIELD_TYPES.join(", ")}`);
        if (f.type === "select") list(`${at}.options`, f.options, null, 2, 20).forEach((o) => text(`${at}.options`, o, 60));
        else if (f.options !== undefined) bad(`${at}.options`, "is only for a select");
        if (f.required !== undefined && typeof f.required !== "boolean") bad(`${at}.required`, "must be true or false");
      });
    }
  } else bad("connect.kind", 'must be "redirect" or "fields"');

  // Pricing, and open source.
  const pricing = l.pricing as Record<string, unknown> | undefined;
  if (!pricing || typeof pricing !== "object" || Array.isArray(pricing)) bad("pricing", "is required");
  else if (l.kind === "open") {
    if (pricing.model !== "free" || Object.keys(pricing).length !== 1) bad("pricing", 'an open-source listing is { "model": "free" }');
  } else if (l.kind === "paid") {
    if (pricing.model !== "partner") bad("pricing.model", 'a paid listing is "partner": the partner bills the business');
    for (const k of Object.keys(pricing)) if (!["model", "label", "url"].includes(k)) bad(`pricing.${k}`, "is not a pricing field");
    text("pricing.label", pricing.label, 40);
    if (!httpsUrl(pricing.url)) bad("pricing.url", "must be an https URL (the partner's own pricing page)");
  }
  if (l.kind === "open") {
    if (!httpsUrl(l.source)) bad("source", "an open-source listing needs the https URL of its adapter's public source");
    if (typeof l.license !== "string" || !SPDX.test(l.license)) bad("license", "an open-source listing needs an SPDX licence id, e.g. MIT or Apache-2.0");
  } else {
    if (l.source !== undefined && !httpsUrl(l.source)) bad("source", "must be an https URL");
    if (l.license !== undefined && (typeof l.license !== "string" || !SPDX.test(l.license))) bad("license", "must be an SPDX licence id");
  }

  // Optional.
  if (l.docs_url !== undefined && !httpsUrl(l.docs_url)) bad("docs_url", "must be an https URL");
  if (l.logo !== undefined && !(httpsUrl(l.logo) && /\.(png|jpe?g|webp)$/i.test(httpsUrl(l.logo)!.path))) bad("logo", "must be an https URL of a PNG, JPEG or WebP image");
  if (l.countries !== undefined) list("countries", l.countries, null, 1, 250).forEach((c) => /^[A-Z]{2}$/.test(c) || bad("countries", `"${c}" is not a two-letter country code`));
  if (typeof l.added !== "string" || !DATE.test(l.added) || Number.isNaN(Date.parse(`${l.added}T00:00:00Z`))) bad("added", "must be a date, YYYY-MM-DD");

  return out;
}
