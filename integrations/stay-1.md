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

Limits BizPlug applies: 8 s for read calls, 20 s for `/v1/book*`; https on the listing's host only, public
addresses only, **no redirect followed** (the requests carry a token). A body over 1 MB is refused.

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

At most 50 units; `id` matches `^[A-Za-z0-9._-]{1,64}$`. Text is plain text, never HTML; BizPlug draws it as text and
does not show `photos` yet. BizPlug may cache this answer for 10 minutes, and shows at most the first 20 units.

## 5. Calendar: `GET /v1/calendar?unit=<id>&from=YYYY-MM-DD&to=YYYY-MM-DD`

`from` to `to` inclusive, at most 62 days.

```json
{ "unit": "villa-azul", "currency": "EUR", "minor_unit": true,
  "days": [ { "date": "2027-03-12", "available": true, "price": 24000, "min_nights": 3 },
            { "date": "2027-03-13", "available": false } ] }
```

One entry per day in the range, in order. `price` is the nightly price for a stay that includes that night, in minor
units when `minor_unit` is true. Optional per day: `min_nights`, `closed_to_arrival`, `closed_to_departure`.
Calendar prices are **indicative**: only a quote is binding, and the plug-in says so. `min_nights`,
`closed_to_arrival` and `closed_to_departure` are shown as advice; BizPlug's calendar screen does not enforce them, so
the adapter's quote must (answer `unavailable` for a stay they forbid). BizPlug may cache this answer for 2 minutes.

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
- `unknown`: the adapter cannot say. No `offer`; optional `reason`.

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
| `booking.direct_booking_url` | Required when this offer's `booking.checkout` includes `partner_link`, else optional; its host must be one of the listing's `booking_hosts`. Each business usually books on its own site: an adapter that sends guests there links to a redirect on a host of its own (in `booking_hosts`, e.g. `https://adapter.example/go/<offer id>`) that forwards to the business's page |
| `booking.checkout` | Which of the listing's `checkout` methods this offer allows (§7) |
| `agent_permission.may_quote_as_official_direct_offer` | Must be true for the offer to be quoted |

`signature` is an object, as in VRP: `{ "jws": "<compact JWS>" }`, the JWS over the `offer` object (its payload equal
to it, compared as canonical JSON), `alg: EdDSA`, with a `kid` from the listing's key set. BizPlug passes the
envelope on unchanged so an assistant can check it again.

## 7. Booking

The listing's `checkout` names the ways a stay can be paid; each offer's `booking.checkout` picks from them, and the
business picks among the ones the listing offers in its Integrations panel.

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

The adapter must check that `offer` is its own, still valid, and for the same stay. Answers:

| `state` | When | Other fields |
| --- | --- | --- |
| `redirect` | `partner_link` | `url` (host in `booking_hosts`) |
| `held` | `bizplug_checkout` | `id`, `hold_until` (at least 35 minutes ahead: BizPlug's checkout page stays open about 31 minutes. A shorter hold is released at once and the booking fails. BizPlug releases an unpaid hold with `DELETE` when its checkout closes) |
| `requested` | `host_confirms` | `id` |

`409 unavailable` when the stay was taken since the quote.

### 7.2 After the hold

- `POST /v1/book/{id}/confirm` with `{ "payment": { "provider": "stripe", "reference": "pi_...", "amount": 72000,
  "currency": "EUR" } }` once BizPlug's checkout succeeded. Answer `{ "state": "confirmed", "reservation_id": "..." }`.
  It must be idempotent: BizPlug calls it again (when the payment is looked at) until it answers `confirmed`, and the
  same call twice confirms once. `amount` is in the currency's minor unit (§1.1).
- `DELETE /v1/book/{id}` releases a hold whose payment failed or expired. Answer `{ "state": "released" }`.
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
`--insecure-local` allows `http://localhost` while developing. It cannot send BizPlug's real `BizPlug-Signature`
(only BizPlug can sign): it sends `test`, so an adapter needs a test mode that accepts it, and must verify the
signature in production.

`scripts/stay-adapter-sample.ts` is a stand-in adapter on 127.0.0.1 (`startSampleAdapter(port, options)`, or
`pnpm tsx scripts/stay-adapter-sample.ts`), with faults to switch on for testing a checker.

## 10. Connecting a business

The listing's `connect.kind` decides how. BizPlug never sees the booking system's own credentials either way.

**`fields`.** The business fills in the listing's fields in BizPlug's portal. BizPlug sends them once, signed, to
`POST /v1/connect` as `{ "fields": { "<key>": "<value>" } }` (no `Authorization`) and does not keep them. The adapter
checks them with the booking system and answers `{ "connection_token": "...", "label": "Guesty account Casa Azul" }`.

**`redirect`.** For a booking system that signs in on its own pages (OAuth):

1. BizPlug opens `connect.url?state=<state>&return_url=<return_url>` in the business's browser. `state` is a compact
   JWS by BizPlug (`typ: bizplug-connect+jwt`, BizPlug's key set as in §2.2) whose payload names the listing, an
   opaque plug-in id, `return` (the same return URL) and `exp` (15 minutes). The adapter must verify it and keep it.
2. The partner signs the business in to the booking system on its own pages.
3. The partner sends the browser to `return_url?state=<the same state>&code=<a one-time code>`. Only that return URL,
   the one inside the signed state, is ever used; it is on `www.bizplug.ai`.
4. BizPlug calls `POST /v1/connect/token` with `{ "code": "...", "state": "..." }` (signed, no `Authorization`). The
   adapter checks that the code is one it issued for that state, unused and less than 10 minutes old, and answers
   `{ "connection_token": "...", "label": "..." }`.

After either, BizPlug calls `GET /v1/status` with the new token; if that fails, it calls `DELETE /v1/connect` and
keeps nothing. `DELETE /v1/connect` (with `Authorization`) revokes a token when the business disconnects or
connects again.
