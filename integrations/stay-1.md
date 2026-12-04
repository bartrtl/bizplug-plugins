# Stay contract `stay/1`

**Status: published.** Plug-ins call adapters from version 0.77.0 (flag `stayProvider`), once a business connects one.

A partner's **adapter** is a small HTTPS service that answers the calls below for the businesses that connected it.
It reads the business's own system (a PMS such as Guesty, Hostaway, Opera, Mews) with credentials the business gave
the partner, never BizPlug. BizPlug's stay engine asks the adapter at chat time and stores nothing it returns, so
there is no sync, poller or webhook on BizPlug's side.

Machine-readable: `contracts/stay-1.openapi.json` (OpenAPI 3.1). Where this page and that file disagree, this page
wins and the file is a bug.

## 1. Scope

| Call | Required | Used for |
| --- | --- | --- |
| `GET /v1/status` | yes | The **Test** button and the billing state |
| `GET /v1/units` | yes | The rooms or homes the plug-in offers |
| `GET /v1/calendar` | yes | The booking calendar: open days, price per day, minimum stay |
| `POST /v1/quote` | yes | The binding price for one stay, signed |
| `POST /v1/book`, `POST /v1/book/{id}/confirm`, `DELETE /v1/book/{id}`, `GET /v1/book/{id}` | when the listing has `book` | A hold and its outcome |
| `POST /v1/connect`, `POST /v1/connect/token`, `DELETE /v1/connect` | by `connect.kind` | Connecting and disconnecting a business (§10) |

`stay/1` covers stays by the night (span `nights`). Other spans and engines get their own contracts (`stay/2`,
`appt/1`, ...); a published contract is never changed in a way an existing adapter would fail.

All paths are relative to the listing's `base_url`. All bodies are JSON (`application/json; charset=utf-8`).

### 1.1 Formats

- A date is `YYYY-MM-DD`. A date-time is UTC to the second, ending in `Z` (`2027-03-12T09:30:00Z`, as JavaScript's
  `toISOString()` writes it, milliseconds allowed); an offset such as `+00:00` is refused.
- Money is an integer. With `minor_unit: true` it is in the currency's minor unit, whose number of digits is the one
  `new Intl.NumberFormat("en", { style: "currency", currency }).resolvedOptions().maximumFractionDigits` gives (2 for
  EUR and USD, 0 for JPY, 3 for KWD). BizPlug charges a signed total with the same digits, so it charges exactly what
  was signed. Amounts BizPlug sends (a payment in §7.2) are always in that minor unit.
  **Caution:** for a few currencies that number is not the same in every JavaScript runtime, because it comes from
  the runtime's ICU data (seen for HUF, COP, IDR, PKR and RSD between Node.js releases). An adapter cannot see which
  release BizPlug runs, so for a currency whose digits its own runtime and ISO 4217 do not agree on, it should
  answer `unknown` rather than sign a total.

## 2. Every request

| Header | Value |
| --- | --- |
| `Authorization` | `Bearer <connection_token>`: the token the adapter issued for this business when it connected (§2.1). Absent only on `POST /v1/connect` and `POST /v1/connect/token`. |
| `BizPlug-Signature` | A compact JWS signed by BizPlug (§2.2). |
| `BizPlug-Contract` | `stay/1` |
| `User-Agent` | `BizPlug/1.0 (+https://www.bizplug.ai)` |

### 2.1 Connection token

Opaque to BizPlug, at most 2,048 characters. It names one business's connection on the partner's side (which PMS
account, which properties). BizPlug keeps it sealed (token-box) and sends it only to the listing's `base_url`. An
adapter answers `401 unauthorized` when the token is unknown or revoked; BizPlug then shows the error on the business's
Integrations tile, where the business connects again, and tells the BizPlug team.

### 2.2 Request signature

`BizPlug-Signature` is a compact JWS, `alg: EdDSA` (Ed25519), `typ: bizplug-request+jwt`, with a `kid` from BizPlug's key set
`https://www.bizplug.ai/.well-known/bizplug-keys.json` (JWKS). Its payload:

```json
{ "iss": "https://www.bizplug.ai", "aud": "<listing base_url>", "htm": "POST", "htu": "<full request URL>",
  "body_sha256": "<base64url SHA-256 of the exact body bytes, or of the empty string>",
  "iat": 1795000000, "exp": 1795000060, "jti": "<random, unique>", "listing": "<listing id>" }
```

An adapter **must** verify it on `/v1/connect*` and `/v1/book*` (signature, `typ`, `aud`, `htm`, `htu`, `body_sha256`,
`exp` not passed, `jti` not seen in the last 2 minutes) and **should** on the read calls. Cache the key set for at
most a day and refetch on an unknown `kid`.

BizPlug sets `exp` 60 seconds after `iat`, so an adapter can refuse a signature that claims a longer life. `aud` is
the listing's `base_url` as the listing writes it, and `htu` is that address without a trailing slash, followed by the
path and query. The contract sets no status for a refused signature and no rule for a key set that cannot be fetched
again: say in `message` that the signature was refused, since BizPlug shows a `401` to the business as a connection
to renew (§2.1).

### 2.3 What BizPlug sends

Read calls carry only a unit id, dates and guest counts. A guest's name, email and phone go only in `POST /v1/book`,
and only after the guest confirmed the booking in the chat. Nothing a guest typed is ever sent as free text.

## 3. Answers and errors

Success is `200` with the body described per call. An error is a non-2xx status with:

```json
{ "error": { "code": "payment_required", "message": "One sentence for the business.", "url": "https://..." } }
```

| Status | `code` | BizPlug does |
| --- | --- | --- |
| 400 | `invalid_request` | Treats the answer as unknown; logs it for the partner |
| 401 | `unauthorized` | Shows the error on the business's Integrations tile and tells the team; the plug-in falls back (§3.1) |
| 402 | `payment_required` | Shows the business `message` on its Integrations tile and tells the team; the Test button shows `url` from `GET /v1/status`; falls back |
| 404 | `not_found` | Unit or hold unknown |
| 409 | `unavailable` | Only on `/v1/book`: the stay was taken since the quote |
| 503 | `upstream_unavailable` | The PMS did not answer; falls back |

BizPlug goes by `error.code` when the body has one. Without it, it goes by the status: 401, 402 and 404 as above,
and any other status (405, 413, 429, 500...) as `upstream_unavailable`. `message` is cut at 300 characters.

Limits BizPlug applies: 8 s for read calls, 20 s for `/v1/book*` and `/v1/connect*`; https on the listing's host
only, public addresses only, **no redirect followed** (the requests carry a token). A body over 1 MB is refused.

### 3.1 Failing closed

Anything BizPlug cannot use (timeout, error, bad signature, a quote for other dates) means **no price, no
availability and no link is quoted from the adapter**. The plug-in falls back to the business's own published
inventory if it has one, else offers to ask the host. It never guesses.

## 4. Units: `GET /v1/units`

```json
{ "units": [ { "id": "villa-azul", "name": "Villa Azul", "max_guests": 6, "bedrooms": 3, "bathrooms": 2,
    "description": "Three-bedroom villa above the bay.", "photos": ["https://..."], "amenities": ["pool", "wifi"],
    "url": "https://villa-azul.example/" } ] }
```

At most 50 units; `id` matches `^[A-Za-z0-9._-]{1,64}$`. `name` and `max_guests` (a whole number, 1 or more) are
required: a unit without them is left out. Text is plain text, never HTML; BizPlug draws it as text, cuts `name` at
120 characters and `description` at 1,000, and does not show `photos` yet. BizPlug may cache this answer for 10
minutes, and shows at most the first 20 units. A unit is one thing to book: there is no field for several identical
rooms of one type.

## 5. Calendar: `GET /v1/calendar?unit=<id>&from=YYYY-MM-DD&to=YYYY-MM-DD`

`from` to `to` inclusive, at most 62 days.

```json
{ "unit": "villa-azul", "currency": "EUR", "minor_unit": true,
  "days": [ { "date": "2027-03-12", "available": true, "price": 24000, "min_nights": 3 },
            { "date": "2027-03-13", "available": false } ] }
```

One entry per day in the range, in order. `price` is the nightly price for a stay that includes that night, in minor
units when `minor_unit` is true. Optional per day: `min_nights`, `closed_to_arrival`, `closed_to_departure`.
Calendar prices are **indicative**: only a quote is binding, and the plug-in says so. BizPlug does not show or
enforce `min_nights`, `closed_to_arrival` and `closed_to_departure` yet, so the adapter's quote must: `unavailable`
for a stay they forbid, and `unknown` when the adapter cannot tell whether they do. BizPlug may cache this answer for
2 minutes.

How BizPlug reads it:

- `unit` must be the unit asked for and `currency` three capital letters, else the answer is not used. Days outside
  the range asked are ignored.
- A day is open only when it is in the answer with `available: true` **and** a `price`. A day that is missing, or
  open without a price, is shown as not open. A day can only be open or not; there is no "not known".
- BizPlug asks for the calendars of the first 20 units at the same moment, so an adapter gets up to 20 calendar
  calls at once for one business and must not repeat its own slow work for each.
- **One currency per connection.** When two units answer in different currencies, or any one of those calendars
  fails, BizPlug uses nothing from the adapter for that question and falls back (§3.1).

## 6. Quote: `POST /v1/quote`

Request:

```json
{ "unit": "villa-azul", "check_in": "2027-03-12", "check_out": "2027-03-15", "adults": 2, "children": 1 }
```

Answer:

```json
{ "state": "quoteable", "offer": { "kind": "signed_verified_stay_offer", "protocol_version": "0.1",
    "offer": { ... }, "signature": { "jws": "<compact JWS>" } },
  "alternatives": [ { "check_in": "2027-03-13", "check_out": "2027-03-16" } ] }
```

`state` is one of:

- `quoteable`: `offer` is present and `offer.availability.available` is true.
- `unavailable`: `offer` is present and signs that the stay is not available. `alternatives` (at most 3) may suggest
  other dates; they are unsigned, so BizPlug quotes one only after a new quote for it.
- `unknown`: the adapter cannot say. No `offer`; optional `reason` (plain text, cut at 200 characters).

`state` must say what the signed offer says: when they disagree, BizPlug treats the quote as `unknown`.

### 6.1 The offer

The offer **is a Vacation Rental Protocol v0.1 offer** (`verified_stay_offer`, vacationrentalprotocol.com), so
BizPlug checks it with the same code as a host's own site (`src/lib/vrp.ts`) and draws it with the same card. The
differences, because the signer is the partner's adapter rather than the host's own domain:

| Field | `stay/1` rule |
| --- | --- |
| `canonical_domain` | The host name of the listing's `base_url` |
| `node_id` | The listing's `id` |
| Signing keys | The JWKS at the listing's `jwks_url` (on the `base_url` host); `kid` must name one of them |
| `request` | `check_in`, `check_out`, `guests` (adults + children) as asked, plus `unit`, `adults`, `children` |
| `valid_until` | At most 15 minutes after `generated_at` |
| `price` | For a quoteable offer: `currency`, `agent_total`, `minor_unit`, `exact: true` required; `breakdown` (night by night) and `adjustments` (cleaning, taxes) recommended. An `unavailable` offer may leave `price` and `booking.direct_booking_url` out |
| `rules` | Recommended: `check_in_time`, `check_out_time`, `pets`, `minimum_guest_age`, `refund_schedule` (rows of `hours_before_checkin` and `refund_percent`) |
| `booking.direct_booking_url` | Required on a quoteable offer whose `booking.checkout` includes `partner_link`, else optional (an `unavailable` offer never needs it); `https`, no user name and no port, and its host must be one of the listing's `booking_hosts`. Each business usually books on its own site: an adapter that sends guests there links to a redirect on a host of its own (in `booking_hosts`, e.g. `https://adapter.example/go/<offer id>`) that forwards to the business's page. BizPlug then vouches only for the adapter's host: where the redirect forwards to, and that the page there shows the signed total, is the adapter's to make sure of |
| `booking.checkout` | Which of the listing's `checkout` methods this offer allows (§7) |
| `agent_permission.may_quote_as_official_direct_offer` | Must be true for the offer to be quoted |

`signature` is an object, as in VRP: `{ "jws": "<compact JWS>" }`, the JWS over the `offer` object (its payload equal
to it, compared as canonical JSON), `alg: EdDSA`, with a `kid` from the listing's key set. BizPlug passes the
envelope on unchanged so an assistant can check it again.

## 7. Booking

The listing's `checkout` names the ways a stay can be paid; each offer's `booking.checkout` picks from them, and the
business picks among the ones the listing offers in its Integrations panel.

For each quote BizPlug uses the business's choice when the offer allows it. When it does not, BizPlug takes the first
of `host_confirms`, `partner_link`, `bizplug_checkout` that the offer allows (`bizplug_checkout` only where the
business can take the payment). When the offer allows none it can use, the stay goes to the business as a plain
request with the signed total, and the adapter is not called again.

| Method | Flow |
| --- | --- |
| `partner_link` | No `/v1/book` needed. The card's **Book & pay** opens `booking.direct_booking_url`. The partner (or the host's own site) takes the booking and the payment. |
| `bizplug_checkout` | `POST /v1/book` holds the stay; BizPlug's checkout charges the **signed `agent_total`** with the business as the merchant; then `POST /v1/book/{id}/confirm`. Needs `BIZPLUG_LIVE_CHECKOUT=on` and the team's approval per business, as all BizPlug checkout does. |
| `host_confirms` | `POST /v1/book` sends a request; the host confirms in their own system. Nothing is paid in the chat. |

### 7.1 `POST /v1/book`

```json
{ "method": "bizplug_checkout", "offer": "<the offer's signature.jws>", "unit": "villa-azul",
  "check_in": "2027-03-12", "check_out": "2027-03-15", "adults": 2, "children": 1,
  "guest": { "name": "Ana Silva", "email": "ana@example.com", "phone": "+351..." } }
```

`guest.name` (at most 120 characters) and `guest.email` (at most 200) are always sent; `guest.phone` (at most 40)
only when the guest gave one. The adapter must check that `offer` is its own, still valid, and for the same stay.

BizPlug asks for a new quote before every `POST /v1/book` and sends no key that marks a repeat. So one offer should
make at most one hold or request, but two booking calls for the same stay carry two different offers, and an adapter
cannot tell a guest's second attempt from a second booking. Answers:

| `state` | When | Other fields |
| --- | --- | --- |
| `redirect` | `partner_link` | `url` (host in `booking_hosts`) |
| `held` | `bizplug_checkout` | `id`, `hold_until` (at least 35 minutes ahead: BizPlug's checkout page stays open about 31 minutes. A shorter hold is released at once and the booking fails. BizPlug releases an unpaid hold with `DELETE` when its checkout closes) |
| `requested` | `host_confirms` | `id` |

`409 unavailable` when the stay was taken since the quote. `id` is at most 128 characters.

### 7.2 After the hold

- `POST /v1/book/{id}/confirm` with `{ "payment": { "provider": "stripe", "reference": "pi_...", "amount": 72000,
  "currency": "EUR" } }` once BizPlug's checkout succeeded. Answer `{ "state": "confirmed", "reservation_id": "..." }`.
  It must be idempotent: BizPlug calls it again (when the payment is looked at) until it answers `confirmed`, and the
  same call twice confirms once. `amount` is in the currency's minor unit (§1.1).
- `DELETE /v1/book/{id}` releases a hold whose payment failed or expired. Answer `{ "state": "released" }`.
- For a `requested` stay BizPlug calls neither `confirm` nor `DELETE`: the host answers it in their own system. The
  contract does not say what an adapter answers if one arrives.
- `GET /v1/book/{id}` answers `{ "state": "held" | "confirmed" | "released" | "requested" | "declined", ... }`. BizPlug
  does not call it yet; it is there for support and later use.

## 8. Status: `GET /v1/status`

```json
{ "ok": true, "label": "Guesty account Casa Azul (3 listings)", "units": 3,
  "billing": { "state": "active" } }
```

`billing.state` is `free`, `trial`, `active` or `payment_required` (with `url`, the partner's own billing page).
BizPlug shows `label` and the billing state in the Integrations panel; it never bills for the partner.

## 9. Conformance

`pnpm integrations:check` checks the listing files and this contract's OpenAPI file.

Partners test a running adapter with the public CLI (`@bizplug/cli` 0.5.1 or later; no BizPlug account needed):

```bash
npx @bizplug/cli integration test https://bizplug.acme.example --token <connection_token> --listing acme-guesty.json
npx @bizplug/cli integration check acme-guesty.json      # the listing check, as the repositories run it
```

`integration test` calls status, units, the calendar (14 days, and a 63-day range that must be refused), a quote for
sample dates (`--unit`, `--dates <in>:<out>` to choose), the signed offer (the Ed25519 signature against the
listing's `jwks_url`, the payload, the 15-minute lifetime, the stay asked for, the price, `canonical_domain`,
`node_id`, `booking.checkout` and `booking_hosts`), an unknown unit (`404 not_found`) and a wrong token
(`401 unauthorized`). It calls `/v1/book` only with `--book` (a hold is released again; nothing is confirmed), and
`--insecure-local` allows `http://localhost` while developing. From CLI 0.5.3 a local adapter is then checked at its
own address: its own host as `canonical_domain`, its own key set (`<base_url>/.well-known/jwks.json`) and its own
`http` booking link, also when a listing that names the deployed address is given. Without a listing and `--jwks`,
the key set is read next to the adapter, else at its origin. It cannot send BizPlug's real `BizPlug-Signature`
(only BizPlug can sign): it sends `test`, so an adapter needs a test mode that accepts it, and must verify the
signature in production.

`scripts/stay-adapter-sample.ts` is a stand-in adapter on 127.0.0.1 (`startSampleAdapter(port, options)`, or
`pnpm tsx scripts/stay-adapter-sample.ts`), with faults to switch on for testing a checker.

## 10. Connecting a business

The listing's `connect.kind` decides how. BizPlug never sees the booking system's own credentials either way.

**`fields`.** The business fills in the listing's fields in BizPlug's portal. BizPlug sends them once, signed, to
`POST /v1/connect` as `{ "fields": { "<key>": "<value>" } }` (no `Authorization`) and does not keep them. The adapter
checks them with the booking system and answers `{ "connection_token": "...", "label": "Guesty account Casa Azul" }`.
A value is at most 2,000 characters, so a longer credential cannot be given this way. A field of type `url` must
start with `https://` and hold no space; anything more (placeholders in it, which host) is the adapter's to check.

**`redirect`.** For a booking system that signs in on its own pages (OAuth):

1. BizPlug opens `connect.url?state=<state>&return_url=<return_url>` in the business's browser. `state` is a compact
   JWS by BizPlug (`typ: bizplug-connect+jwt`, BizPlug's key set as in §2.2) whose payload is
   `{ "kind": "partner-connect", "listing": "<listing id>", "plugin": "<opaque id>", "client": "<opaque id>",
   "return": "<the same return URL>", "exp": <15 minutes ahead>, "nonce": "<random>" }`. The adapter must verify it
   (signature, `typ`, `listing`, `exp`) and keep it; `plugin` and `client` mean nothing to an adapter.
2. The partner signs the business in to the booking system on its own pages.
3. The partner sends the browser to `return_url?state=<the same state>&code=<a one-time code>`. Only that return URL,
   the one inside the signed state, is ever used; it is on `www.bizplug.ai`.
4. BizPlug calls `POST /v1/connect/token` with `{ "code": "...", "state": "..." }` (signed, no `Authorization`). The
   adapter checks that the code is one it issued for that state, unused and less than 10 minutes old, and answers
   `{ "connection_token": "...", "label": "..." }`. The two times are different things: the business has 15 minutes
   from opening the page to coming back, and BizPlug exchanges the code at once, so 10 minutes for the code is ample.
   `code` is at most 512 characters.

Both connect calls are given 20 seconds. After either, BizPlug calls `GET /v1/status` with the new token; if that
fails, it calls `DELETE /v1/connect` and keeps nothing. `DELETE /v1/connect` (with `Authorization`) revokes a token when the business disconnects or
connects again.
