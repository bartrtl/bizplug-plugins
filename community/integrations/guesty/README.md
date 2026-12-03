# bizplug-guesty

An open-source adapter that puts a vacation rental's **Guesty** listings into its BizPlug plug-in in ChatGPT and
Claude: the homes, the open nights and nightly prices, and a binding price for a stay, quoted by Guesty itself and
signed. It speaks BizPlug's **stay/1** contract (`docs/stay-contract.md` and `contracts/stay-1.openapi.json` in
BizPlug's repository), so BizPlug needs no Guesty code of its own.

BizPlug and this project are not affiliated with, endorsed by or sponsored by Guesty. "Guesty" is Guesty's trademark,
used here only to say which system the adapter reads.

## What it does

| stay/1 call | Guesty Open API |
| --- | --- |
| `GET /v1/units` | `GET /v1/listings` (active, listed listings, or the ones the business chose; first 50) |
| `GET /v1/calendar` | `GET /v1/availability-pricing/api/calendar/listings/{id}` (availability by status, or by allotment for a multi-unit listing; price, minimum nights, closed to arrival and departure) |
| `POST /v1/quote` | The calendar first (booked nights, minimum stay, closed to arrival or departure and too many guests answer a signed `unavailable`, with up to three nearby stays), then `POST /v1/quotes` with the listing's terms kept (`ignoreCalendar`, `ignoreTerms`, `ignoreBlocks` false). The cheapest applicable rate plan becomes a VRP v0.1 offer signed with Ed25519, valid 10 minutes |
| `POST /v1/book`, `host_confirms` | `POST /v1/reservations-v3/quote` with status `inquiry`: the host confirms in Guesty |
| `POST /v1/book`, `bizplug_checkout` | The same with status `reserved` for 12 hours (`reservedUntil: 12`): a real hold in Guesty's calendar. stay/1 asks for at least 35 minutes and Guesty's only shorter holds are 10, 15 and 30 minutes, so the hold is 12 hours and BizPlug releases it with `DELETE /v1/book/{id}` when the payment fails or its page expires. `hold_until` is the real end of Guesty's hold |
| `POST /v1/book/{id}/confirm` | `PUT /v1/reservations-v3/{id}/status` `confirmed`, then `POST /v1/payments/record` (method `OTHER`, the BizPlug checkout reference in the note). Idempotent across instances: the hold is first claimed in the store by an atomic conditional update (held to confirming), so only one instance confirms it and records the payment; a second call answers the same confirmation, or `503` with `Retry-After` while the first is still working. A claim left by a stopped instance is taken over after 2 minutes |
| `DELETE /v1/book/{id}` | `PUT /v1/reservations-v3/{id}/status` `canceled` |
| `GET /v1/book/{id}` | `GET /v1/reservations-v3?reservationIds[]=` |
| `POST /v1/book`, `partner_link` | No Guesty call: the offer's `direct_booking_url` is `https://<adapter>/go/<offer id>`, which sends the guest to the business's own booking page with the stay filled in. It forwards only to the host of the booking page the connected business saved (its host may not contain a placeholder), never to an address from the request, and stops when the business disconnects |
| `GET /v1/status` | Listings again; `billing.state` is always `free` |

Prices: Guesty gives major units (116.4 USD); the adapter answers minor units (11640). A currency's minor unit is
its digits as `Intl.NumberFormat("en", { style: "currency", currency }).resolvedOptions().maximumFractionDigits`
gives them (2 for USD and EUR, 0 for JPY, 3 for KWD), the definition stay/1 uses. The calendar and the quote are in
the listing's currency; when Guesty quotes a rate plan in another currency than the calendar's, the quote answers
`unknown` rather than a total in the wrong money. Times in an offer are UTC, to the second, ending in `Z`.
The quote's total is the sum of the guest's invoice items (accommodation, cleaning, fees, taxes); each item other
than the accommodation fare is an `adjustment`, and the nights come from the accommodation fare's breakdown.

Rules in the offer: check-in and check-out times and pets, only as the listing states them. No refund schedule:
Guesty names a cancellation policy (`moderate`) but the API does not give its rows, and the adapter will not guess.

## Guesty's limits, and what the adapter does about them

- **Five access tokens a day per client ID** (tokens live 24 hours). The token is stored with the connection,
  sealed, shared by every instance, reused until 5 minutes before it expires, and concurrent refreshes share one
  request. A 401 that is about the token is retried once with a new token, never more than once in 10 minutes.
  msg2ai-server's Guesty sync read a stored token without checking its expiry and failed silently when it lapsed;
  that is what this design avoids.
- **Guesty answers 401 for some refusals that are not about the token** (a quote the calendar does not allow), so a
  401 counts as a token problem only when its body says so, and the calendar is checked before quoting.
- **Rate limits:** a Guesty 429 becomes stay/1's `503 upstream_unavailable` with Guesty's `Retry-After`. Listings are
  cached 5 minutes per connection.

## Guest messages from Guesty

Creating a reservation (an inquiry, or a hold for BizPlug's checkout), confirming it and cancelling a hold are
reservation events in Guesty, and **Guesty automations the business has set up may message the guest on them**
(an inquiry reply, a booking confirmation, a cancellation notice). Guesty's Open API documents no flag to keep a
reservation created or cancelled through it from triggering automations [verify with Guesty], so the adapter sends
none. A business that does not want a guest messaged when an unpaid hold is released should limit its automations
to the `confirmed` status, or to channels other than direct or manual reservations. Reservations are created with
`origin: "BizPlug"`, which automations can filter on [verify].

## Deploy

Node 22.18 or later (TypeScript runs as is, with no build step) and MongoDB.

```bash
npm ci --omit=dev
npm run key            # prints ADAPTER_SIGNING_KEY, ADAPTER_KEY_ID and CONNECTION_SECRET_KEY; keep them secret
npm start              # PORT, default 8787
```

| Variable | |
| --- | --- |
| `ADAPTER_BASE_URL` | Required. The public https address, exactly the listing's `base_url`. BizPlug signs requests for it |
| `ADAPTER_SIGNING_KEY` | Required. Ed25519 private key, PKCS8 PEM (`\n` for line breaks) or a JWK. Signs the offers |
| `ADAPTER_KEY_ID` | The `kid` in the key set; default is the key's thumbprint |
| `CONNECTION_SECRET_KEY` | Required. 32 bytes, base64: seals the Guesty client secrets and tokens |
| `MONGODB_URI`, `MONGODB_DB` | Required unless `ADAPTER_BASE_URL` is on localhost and `NODE_ENV` is not `production`, where everything is kept in memory (`bizplug_guesty` by default) |
| `LISTING_ID` | The listing's `id`, the offers' `node_id`. Default `guesty` |
| `BIZPLUG_KEYS_URL` | BizPlug's key set. Default `https://www.bizplug.ai/.well-known/bizplug-keys.json` |
| `REQUIRE_SIGNED_READS` | `on` also requires BizPlug's signature on the read calls (always required on connect and book) |
| `ADAPTER_TEST_MODE` | `on` accepts `BizPlug-Signature: test`, for `bizplug integration test`. Refused when `NODE_ENV=production` unless `ADAPTER_TEST_MODE_FORCE=on` |
| `GUESTY_API_BASE`, `GUESTY_TOKEN_URL` | Default `https://open-api.guesty.com` and its `/oauth2/token` |

The key set is served at `<base_url>/.well-known/jwks.json` (the listing's `jwks_url`). Rotate the signing key by
deploying a new one: offers live 10 minutes, so there is little to wait for.

Any host that runs a Node server works (a container, Render, Fly.io, Railway, a VM). `server.ts` is a thin
`node:http` wrapper around `createApp` in `app.ts`, a fetch-style `Request → Response` handler, if you prefer to
mount it elsewhere.

The adapter answers only under the path of `ADAPTER_BASE_URL` (`https://stays.adapters.bizplug.ai/guesty/...`); any
other path answers 404. When MongoDB cannot be reached at start, calls that need it answer 503 and the adapter
connects again after five seconds; it does not have to be restarted.

Give each adapter a database of its own: the collections (`connections`, `jtis`, `offers`) have no prefix, so two
adapters in one database would mix their records. It can be on a cluster that other things use, with a database
user that can read and write this database only.

**On Vercel.** `Dockerfile.vercel` runs the same server as a container image, on port 80 (`PORT` for another one).
In this order:

1. Create a project with this folder as its root directory, and set the variables above for Production before the
   first deployment (Vercel makes a new project's first deployment its production one).
2. Deploy to production from this folder (`vercel deploy --prod`), not from the repository's root. A variable
   changed later takes effect at the next deployment.
3. When this adapter has the host of `ADAPTER_BASE_URL` to itself, add that host as the project's domain. When
   adapters share a host, one project owns the domain and forwards `/guesty/` to this project, with the path kept;
   give this project a domain of its own to forward to, because Vercel's deployment protection can refuse calls to
   its `vercel.app` addresses. `ADAPTER_BASE_URL` stays the shared address, which is the one BizPlug signs for.
4. Check it: `<base_url>/.well-known/jwks.json` answers the key set, and `<base_url>/v1/status` with a made-up
   bearer token of 16 characters or more answers 401 `unauthorized`, which it can only do after asking the database.

The adapter has no rate limit of its own; put it behind a proxy that has one.

## Connect a business

In the BizPlug portal, the business opens **Integrations**, picks **Guesty (open-source adapter)** and fills in:

1. **Guesty client ID** and **client secret**: in Guesty, create an Open API application (Integrations >
   Guesty Open API, or the Marketplace's Open API page, depending on the account) **[verify the menu path]**. The
   secret is shown once.
2. **Your booking page** (optional): where guests book and pay on the business's own site. Placeholders `{unit}`
   (the Guesty listing ID), `{check_in}`, `{check_out}`, `{adults}`, `{children}`, `{guests}` are filled in;
   without placeholders the stay is added as query parameters. Without a booking page, the plug-in offers BizPlug's
   checkout or a request the host confirms, not a link.
3. **Listing IDs** (optional): only these listings.

The adapter checks the credentials with Guesty (this uses one of the day's five tokens) and the listings, then
answers BizPlug a connection token. It keeps the client secret sealed and only a hash of the connection token.
Disconnecting in the portal deletes the connection here.

## What it keeps

The connection (client ID, sealed secret and token, booking page, listing IDs), each quote for a day (to book it and
for the `/go` link), and each booking's Guesty reservation ID, state and BizPlug payment reference. A guest's name,
email and phone are sent to Guesty on a booking and not kept here. Nothing is logged but an error's type.

## Tests

```bash
npm test         # node:test against recorded Guesty answers (test/fixtures), no network
npm run typecheck
```

## Not verified against a live Guesty account

Read from Guesty's Open API reference (open-api-docs.guesty.com) and tested against recorded answers. Marked
`[verify]` in the code, and to confirm with a sandbox account before a business relies on it:

- the calendar's envelope (`{ data: { days } }`), the reservations list's envelope, and `ids` as comma-separated;
- the guest total as the sum of `invoiceItems` (on a listing with exclusive taxes);
- the body of a token 401 compared with a refusal 401;
- a guest without a phone (`phones: []`) and a one-word name (`lastName: "-"`) on a reservation;
- that a `reserved` reservation releases its nights when its 12-hour `reservedUntil` passes;
- whether automations can be kept from running on reservations created or cancelled through the API.

## Publishing

This code lives in the public repository [msg2ai/bizplug-plugins](https://github.com/msg2ai/bizplug-plugins), in
`community/integrations/guesty/`, next to where its listing goes (`community/integrations/guesty.json`). The listing
(`listing/guesty.json` here) is added by its own pull request once the adapter is deployed: its `base_url`, `jwks_url`
and `booking_hosts` name the deployed host, and a merged listing is offered to businesses within minutes.

## Licence

MIT
