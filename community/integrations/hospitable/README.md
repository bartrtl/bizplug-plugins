# bizplug-hospitable

An open-source adapter that puts a vacation rental's **Hospitable** properties into its BizPlug plug-in in ChatGPT
and Claude: the homes, the open nights and nightly prices and, for a business on Hospitable's Direct plan, a binding
price for a stay, quoted by Hospitable itself and signed. It speaks BizPlug's **stay/1** contract
(`integrations/stay-1.md` and `stay-1.openapi.json` in
[msg2ai/bizplug-plugins](https://github.com/msg2ai/bizplug-plugins)), so BizPlug needs no Hospitable code of its own.

BizPlug and this project are not affiliated with, endorsed by or sponsored by Hospitable. "Hospitable" is
Hospitable's trademark, used here only to say which system the adapter reads.

## What it does

| stay/1 call | Hospitable Public API v2 |
| --- | --- |
| `GET /v1/units` | `GET /properties` (100 a page, the account's first 1,000). Offered: the properties the business chose, else those Hospitable marks `listed`; always only those with a guest capacity (`capacity.max`); the first 50 by name |
| `GET /v1/calendar` | `GET /properties/{uuid}/calendar`: a day is open only when `status.available` is true; `price.amount`, `min_stay`, `closed_for_checkin`, `closed_for_checkout`. A day Hospitable leaves out of its answer is shown closed |
| `POST /v1/quote` | The calendar first (a taken night, a minimum stay, a day closed to arrival or departure and too many guests answer a signed `unavailable`, with up to three nearby stays), then `POST /properties/{uuid}/quote`. Its `financials.totals.total` becomes a VRP v0.1 offer signed with Ed25519, valid 10 minutes |
| `POST /v1/book`, `partner_link` | No Hospitable call: the offer's `direct_booking_url` is `https://<adapter>/go/<offer id>`, which sends the guest to the quote's own `booking_url`, Hospitable's booking flow, where the guest books and pays |
| `GET /v1/status` | Properties again; `billing.state` is always `free` |
| `POST /v1/connect` or `POST /v1/connect/token` | A Personal Access Token, or Hospitable's OAuth sign-in (below) |

Booking is `partner_link` only. The adapter does not offer `bizplug_checkout` or `host_confirms`, and answers `400`
to them, because Hospitable's API has nothing to build them on without guessing: see "Not built, and why".

**Prices and currencies.** Hospitable gives money as integers in the currency's minor unit, counted the ISO 4217
way (its Currencies page: 15000 is 150.00 USD, 50000 is 50,000 JPY). stay/1 counts a minor unit with the digits
`Intl.NumberFormat` gives, and those are not the same everywhere: for some currencies they differ from ISO 4217,
and they changed between Node releases (HUF, COP, IDR and PKR have 2 digits in Node 20 and 23 and none in Node
22.23 and 26). An adapter and BizPlug on different releases would read one signed number a hundred times apart. So
the adapter passes an amount on only in a currency whose digits are the same in ISO 4217 and in its own runtime,
and never in AFN, ALL, AMD, CLF, COP, HUF, IDR, IQD, IRR, KPW, LAK, LBP, MGA, MMK, PKR, RSD, SLL, SOS, SYP, UYI, UYW
or YER. In those, the calendar shows open nights without a price and a quote is `unknown`. A price of 0 is left out.

**The quote.** The total is Hospitable's `financials.totals.total`. `sub_total`, `total_fees` and `total` must all
be there and Hospitable's documented sum must hold (`total = sub_total + total_fees - discounts + taxes`); the total
must be above zero, and a fee or a tax may not be negative. Discounts and taxes are the offer's `adjustments` (a
discount always lowers the total). The fee lines are adjustments too when they add up to `total_fees`; when they do
not, one line "Fees" with `total_fees` is shown instead, because Hospitable does not say whether the resort,
management and community fees inside `sub_total` are also among the fee lines. There is no night-by-night
`breakdown` (Hospitable's quote has none, and the calendar's prices are not the quote's) and no `public_total`.

Anything else is `unknown`, never a guessed price: no total, two totals, an amount that is not an integer, another
currency than the calendar's, a booking link on a host the adapter does not forward to, a calendar that does not
cover every day of the stay. A quote Hospitable refuses (400, 403, 404, 422) is `unknown` too, never "taken":
Hospitable does not publish what those answers mean for a quote.

**Rules in the offer.** Check-in and check-out times as the property states them, and "pets not allowed" when it
says so. "Pets allowed" is not said: the quote is asked without pets (stay/1 has none to pass on), so its total has
no pet fee in it. No refund schedule: Hospitable gives the cancellation policy as sentences
(`bookings.booking_policies.cancellation`), not as rows of hours and percent, and the adapter will not turn one into
the other.

## What a business needs in Hospitable

- **An active Direct plan, for prices that bind.** Hospitable's quote endpoint is for Direct properties ("An active
  Direct plan is required"). Without it the plug-in still gets homes, open nights and the calendar's nightly prices
  from this adapter, and no quote, so it falls back to the business's published rates or to asking the host.
- **Access that covers** `property:read`, `calendar:read` and `quote:write`.
- **Properties in one currency.** BizPlug refuses an adapter's inventory when its units are priced in different
  currencies. A business with homes in two currencies names the property IDs of one (Personal Access Token
  connections only; with Hospitable sign-in there is nowhere to name them yet).

## Two ways to connect, one per deployment

Hospitable's Authentication page says an integration built for others must use its OAuth flow as an approved
vendor, and that Personal Access Tokens are for a host's own use ("We do not recommend storing other users' Personal
Access Tokens").

| | Hospitable sign-in (OAuth) | Personal Access Token |
| --- | --- | --- |
| For | An adapter that serves many businesses | A host or manager running the adapter for its own account |
| Set | `HOSPITABLE_CLIENT_ID` and `HOSPITABLE_CLIENT_SECRET` | Neither |
| Listing | `connect.kind: "redirect"`, `connect.url: <base_url>/connect` (`listing/hospitable.json`) | `connect.kind: "fields"` (`listing/self-hosted/hospitable-self-hosted.json`) |
| Needs | Hospitable's approval as a vendor, with the redirect URL `<base_url>/oauth/callback` and the three scopes above | A token made in Hospitable under Apps > API access |

**Hospitable sign-in.** BizPlug opens `<base_url>/connect?state=...&return_url=...`. The adapter checks BizPlug's
signed state (its signature, `typ`, listing, expiry, and that the return URL is the one in the state and on
BizPlug's site), accepts each state once, sets a cookie for this attempt in that browser and sends it to
Hospitable's authorization page with a state of its own. Hospitable sends the browser back to
`<base_url>/oauth/callback`; only the browser that started may finish. The adapter exchanges Hospitable's code for
tokens, checks them by listing the properties, and sends the browser to BizPlug's return URL with BizPlug's state
and a one-time code. BizPlug exchanges that code at `POST /v1/connect/token` within 10 minutes. A connection that is
never handed over is removed after 10 minutes.

Access tokens live 12 hours and are renewed 5 minutes early, once for concurrent calls in one process. Hospitable
gives a new refresh token on each renewal and asks integrations to keep the one before as a fallback, so the adapter
does. When several instances share one database and renew at the same moment, the one Hospitable refuses takes the
tokens the other saved. A 401 on an API call renews once and retries, and never more than once in 10 minutes.
Hospitable's refresh tokens expire after 90 days, so a connection whose tokens were not renewed for 90 days must be
connected again.

**Personal Access Token.** The business pastes the token and, if it wants, the property IDs to offer. A token
Hospitable no longer accepts answers `401 unauthorized`, which BizPlug shows on the business's Integrations tile.

## Deploy

Node 22.18 or later (TypeScript runs as is, with no build step) and MongoDB. Run it under something that restarts
it (a container platform, systemd).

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
| `CONNECTION_SECRET_KEY` | Required. 32 bytes, base64: seals Hospitable's tokens. Changing it makes every connection unreadable |
| `MONGODB_URI`, `MONGODB_DB` | Required unless `ADAPTER_BASE_URL` is on localhost, where everything is kept in memory (`bizplug_hospitable` by default) |
| `LISTING_ID` | The listing's `id`: the offers' `node_id`, and the listing BizPlug's signatures and states must name. Default `hospitable` |
| `HOSPITABLE_CLIENT_ID`, `HOSPITABLE_CLIENT_SECRET` | Vendor credentials from Hospitable's Partner Portal. Set both for Hospitable sign-in; set neither for Personal Access Tokens |
| `HOSPITABLE_BOOKING_HOSTS` | Hosts `/go/<offer id>` may forward a guest to, separated by commas. Default `booking.hospitable.com` |
| `BIZPLUG_KEYS_URL`, `BIZPLUG_ISSUER` | BizPlug's key set and site. Default `https://www.bizplug.ai/.well-known/bizplug-keys.json` and `https://www.bizplug.ai` |
| `REQUIRE_SIGNED_READS` | `on` also requires BizPlug's signature on the read calls (always required on connect and book) |
| `ADAPTER_TEST_MODE` | `on` accepts `BizPlug-Signature: test`, for `bizplug integration test`. Accepted only when `ADAPTER_BASE_URL` is on localhost and `NODE_ENV` is not `production`; anywhere else it also needs `ADAPTER_TEST_MODE_FORCE=on` |
| `HOSPITABLE_API_BASE`, `HOSPITABLE_AUTH_BASE` | Default `https://public.api.hospitable.com/v2` and `https://auth.hospitable.com` |

The key set is served at `<base_url>/.well-known/jwks.json` (the listing's `jwks_url`). `server.ts` is a thin
`node:http` wrapper around `createApp` in `app.ts`, a fetch-style `Request → Response` handler.

**The database.** Give each adapter a database of its own: the collections (`connections`, `jtis`, `offers`,
`attempts`) have no prefix, so two adapters in one database would mix their records. It can be on a cluster that
other things use. Use a database user that can read and write this database only, and let the cluster accept
connections from where the adapter runs. MongoDB makes the database at the first write.

**On Vercel.** `Dockerfile.vercel` runs the same server as a container image. The image listens on port 80; set
`PORT` for another one. In this order:

1. Create a project with this folder as its root directory, and set the variables above for Production before the
   first deployment. Vercel makes a new project's first deployment its production one, whatever you asked for, and
   without `MONGODB_URI` the server stops at start and every call answers 500.
2. Add the host of `ADAPTER_BASE_URL` as the project's domain. When the domain's DNS is somewhere else, add the
   record Vercel shows there, a CNAME to `cname.vercel-dns.com` or the project's own target.
3. Deploy to production from this folder (`vercel deploy --prod`), not from the repository's root: there is no
   image to build there. A variable changed later takes effect at the next deployment, so deploy again.
4. Check it: `<base_url>/.well-known/jwks.json` answers the key set, and `<base_url>/v1/status` with any bearer
   token answers 401 `unauthorized`, which it can only do after asking the database.

Vercel's standard deployment protection covers the project's `vercel.app` addresses, not its own domain, so it
can stay on.
`<base_url>/connect` answers 404 until both vendor credentials are set.

The adapter has no rate limit of its own; put it behind a proxy that has one. Each Hospitable call is given 3.5
seconds, because BizPlug waits 8 for a quote and a quote is a calendar and then a quote.

## What it keeps

The connection (Hospitable's tokens sealed with AES-256-GCM, the chosen property IDs, a label, when it was made, and
only a SHA-256 of the connection token), each quote for a day (to answer `/go/<offer id>`), a connection attempt for
at most 15 minutes, and BizPlug's signature ids for a few minutes. **No guest details:** BizPlug sends none on a
quote and the adapter sends none to Hospitable. If a `POST /v1/book` for `partner_link` carries a guest, it is not
read, stored or passed on. The log has a line at start and, for an error, its type, never its text.

## Tests

```bash
npm test         # node:test against a stand-in Hospitable built from its published reference; no network
npm run typecheck
TEST_MONGODB_URI=mongodb://127.0.0.1:27017 npm test   # also runs the store's contract on MongoDB
```

`npm test` alone does not touch MongoDB. With the stand-in Hospitable, BizPlug's own conformance run
(`bizplug integration test --listing listing/hospitable.json --book`) passes its 16 checks, with two notes: it
ran on localhost rather than at the listing's address, and the offer has no night-by-night `price.breakdown`, so
the card shows less.

## Not verified against a live Hospitable account

`node scripts/live-check.ts` checks most of the points below against a real account. It asks for a Personal Access Token
at a hidden prompt and never stores it, reads properties and calendars, and asks Hospitable for quotes; it creates no
reservation. Its report, `scripts/live-report.json`, holds no token but does hold the account's property names,
calendar and prices: do not share it publicly. Set `BIZPLUG_REPO` to a checkout of BizPlug's site to add its conformance
run; without it, that part is skipped.

Everything here is read from Hospitable's developer documentation (developer.hospitable.com, 1 December 2026) and
tested against answers built from its schemas. **No call was made to Hospitable.** To confirm with an account that
has a Direct plan before a business relies on it:

1. **The quote's totals.** The reference types `financials.totals.total` (and `sub_total`, `total_fees`,
   `total_without_taxes`) as a *list* of `{ label, category, amount, formatted }`. The adapter reads a list with
   exactly one entry, and also a single object; anything else is `unknown`.
2. **The quote's sum.** Whether `sub_total + total_fees - discounts + taxes = total` holds on real quotes (a
   security deposit, an extra-guest fee), whether `sub_total` and `total_fees` are always there, and whether a fee
   or a tax can be negative. Where any of that fails, the quote is `unknown`.
3. **Whether a quote checks the stay.** The quote endpoint is not documented to refuse taken nights, a stay under
   the minimum, a closed day, a maximum stay or advance notice, and its 400 and 404 answers are not published. The
   adapter checks the calendar first and reads a refusal as `unknown`; a rule that is in neither (a maximum stay)
   would be quoted. Manual reservations skip some checks for Personal Access Tokens; whether quotes do is not said.
4. **How long a quote and its `booking_url` live,** and whether the price can change before the guest books. The
   signed offer lives 10 minutes; `/go/<offer id>` answers for a day.
5. **Where `booking_url` is hosted.** The reference names `https://booking.hospitable.com/book/external/...` for a
   property on no site or several. For a property on exactly one Direct site "that site id is used", and the host
   is not stated. The adapter forwards to `booking.hospitable.com` only; a quote with a link elsewhere is `unknown`
   until its host is added to `HOSPITABLE_BOOKING_HOSTS`.
6. **Whether a quote shows up for the host** (in the inbox or as an inquiry), messages anyone, costs anything or is
   rate limited. The adapter asks for one on every price question and sends no guest details with it.
7. **`quote:write` on a Personal Access Token.** The reference names read and write for tokens; that a write token
   may quote is not stated.
8. **What `listed` means, and a null `capacity.max`.** The reference says only that `listed` is a boolean. The
   adapter offers `listed` properties unless the business names property IDs, which are offered whatever `listed`
   says; a property without `capacity.max` is never offered, because a unit must state its guests.
9. **The calendar's days.** That an entry is the night starting on that date; that `closed_for_checkin` is about
   the day of arrival and `closed_for_checkout` about the day of departure; that the arrival day's `min_stay` is the
   one that applies; that `price.amount` is per night; that every day asked for is answered; and what "today" is
   (the adapter uses UTC and never reads the property's `timezone`).
10. **Guests.** Hospitable's quote counts `children` as under 11 and has `infants` (under 3) and `pets` of its own.
    stay/1 has adults and children with no ages, so its children are sent as Hospitable's children, and infants and
    pets are never sent. That `capacity.max` counts adults and children together is assumed.
11. **The calendar's range.** No limit is published; the adapter asks for at most 62 days in one call and reads a
    longer stay in several calls at once.
12. **Rate limits.** The calendar is 1,000 requests a minute per vendor or account; other limits are not published,
    nor is a `Retry-After` header. A 429 becomes `503 upstream_unavailable` with Hospitable's `Retry-After` when it
    sends one, else 60 seconds.
13. **Errors.** That a dead token answers 401 (not 403), that a missing Direct plan answers 4xx (not 5xx, which
    would be a `503` here rather than `unknown`), and that a refused OAuth client answers `invalid_client`.
14. **Refresh tokens.** Whether one works once or for the 60 minutes Hospitable mentions, and so which pair is the
    good one when two instances renew at the same moment. No endpoint to revoke a grant is published, so
    disconnecting deletes the tokens here and leaves the grant in Hospitable until the host removes the app there.
15. **Currencies.** That Hospitable's minor units follow ISO 4217 for every currency (its page names the moneyphp
    library); that a quote is in the calendar's currency (the calendar uses the lead listing's); and that property
    IDs are UUIDs, `per_page=100` works and `check-in` is a local `HH:MM`.
16. **Parent and child properties** (`parent_child`). Each is offered as a unit of its own, on the assumption that
    Hospitable's calendar already closes one when the other is booked.

## Not built, and why

- **`bizplug_checkout`.** stay/1 needs a hold of at least 35 minutes that is released when the payment fails, and a
  payment recorded on the confirmed reservation. Hospitable's API creates a *manual reservation*
  (`POST /reservations`), which is a booking from the moment it exists; it documents no held or pending state and
  no way to record a payment. A manual reservation also takes its financials from the caller, not from the quote.
- **`host_confirms`.** Hospitable's API reads inquiries and cannot create one.

Both would need Hospitable to add something, or BizPlug to decide that a manual reservation that is cancelled when
the payment fails is acceptable to hosts (it may trigger the host's booking and cancellation messages to the guest).

## Publishing

This code is meant for the public repository [msg2ai/bizplug-plugins](https://github.com/msg2ai/bizplug-plugins),
in `community/integrations/hospitable/`, next to where its listing goes (`community/integrations/hospitable.json`).
The listing (`listing/hospitable.json` here) is added by its own pull request once the adapter is deployed and
Hospitable has approved the vendor application: its `base_url`, `jwks_url`, `booking_hosts` and `connect.url` name
the deployed host (`https://stays.adapters.bizplug.ai/hospitable`, so the redirect URL to give Hospitable is
`https://stays.adapters.bizplug.ai/hospitable/oauth/callback`), and a merged listing is offered to businesses within
minutes.

## Licence

MIT
