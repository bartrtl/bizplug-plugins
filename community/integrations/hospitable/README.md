# bizplug-hospitable

An open-source adapter that puts a vacation rental's [Hospitable](https://hospitable.com) properties into its
[BizPlug](https://www.bizplug.ai) plug-in in ChatGPT and Claude: the homes, the open nights and nightly prices and,
for a business on Hospitable's Direct plan, a binding price for a stay, quoted by Hospitable itself and signed. It
speaks BizPlug's `stay/1` contract (`integrations/stay-1.md` and `stay-1.openapi.json` in
[msg2ai/bizplug-plugins](https://github.com/msg2ai/bizplug-plugins)) on one side and Hospitable's Public API v2 on
the other, so BizPlug needs no Hospitable code of its own.

**Not tested against a live Hospitable account.** Everything here is built from Hospitable's published documentation
and tested against a stand-in made from its schemas. Read "Not verified against a live Hospitable account" before a
business relies on it.

BizPlug and this project are not affiliated with, endorsed by or sponsored by Hospitable. "Hospitable" is
Hospitable's trademark, used here only to say which system the adapter reads.

MIT licence. No database, no dependencies, no call to an AI. No guest data is kept, and none is sent to Hospitable.

## Try it

Node 22.18 or later, and nothing else: no install, no account, no database, no keys to make.

```bash
git clone https://github.com/msg2ai/bizplug-plugins
cd bizplug-plugins/community/integrations/hospitable
npm run demo
```

The demo starts the adapter on your machine with a stand-in for Hospitable, then plays BizPlug's part: it connects
with an access token, lists the properties, reads a calendar, gets a signed quote and asks for its booking link.
Every request is signed the way BizPlug signs, and the adapter checks it the way it checks BizPlug. Nothing leaves
your machine, and what your shell sets for the real Hospitable (`HOSPITABLE_...`) is left out of this run.

```
  ok    a connect without BizPlug's signature is refused (401)
  ok    connect: "Hospitable: 1 property". The token is 147 characters: the connection itself, sealed. The adapter kept no copy of it.
  ok    the same signature a second time is refused (401)
  ok    a changed token is refused (401)
  ok    quote 0e8a6a53-9c1f-4b7e-a4a1-3f1d2c5b7a10, 2027-01-15 to 2027-01-17: 429.12 USD, signed and verified; pay by partner_link
  ok    book (partner_link): redirect, http://127.0.0.1:34597/go/AQNenujiTHOep5hwPWrCUelNQKqYM8AbsJZI...
```

With a real Hospitable account, still on your machine:

```bash
npm run dev                                          # the adapter on http://127.0.0.1:8787, asking the real Hospitable
npm run play -- access_token=<your access token>     # in another terminal: BizPlug's part
```

`play` ends with a connection token. BizPlug's own conformance test takes it:

```bash
npx @bizplug/cli integration test http://127.0.0.1:8787 --insecure-local --token <the token>
```

The adapter is built on the [adapter kit](../kit/README.md) next to it, which holds everything that is not about
Hospitable: BizPlug's signature, the sealed tokens, the routes, the server.

## What it does

| stay/1 call | Hospitable Public API v2 |
| --- | --- |
| `POST /v1/connect` or `POST /v1/connect/token` | A Personal Access Token, or Hospitable's sign-in (see "Two ways to connect"). Either way the access is checked by listing the account's properties before a connection token is answered |
| `GET /v1/status` | Properties again; `billing.state` is always `free` |
| `GET /v1/units` | `GET /properties` (100 a page, the account's first 1,000). Offered: the properties the business chose, else those Hospitable marks `listed`; always only those with a guest capacity (`capacity.max`); the first 50 by name. Kept in memory five minutes |
| `GET /v1/calendar` | `GET /properties/{uuid}/calendar`: a day is open only when `status.available` is true; `price.amount`, `min_stay`, `closed_for_checkin`, `closed_for_checkout`. A day Hospitable leaves out of its answer is shown closed |
| `POST /v1/quote` | The calendar first (a taken night, a minimum stay, a day closed to arrival or departure and too many guests answer a signed `unavailable`, with up to three nearby stays), then `POST /properties/{uuid}/quote`. Its `financials.totals.total` becomes a VRP v0.1 offer signed with Ed25519, valid 10 minutes. Nothing is stored |
| `POST /v1/book`, `partner_link` | No Hospitable call: the offer's `direct_booking_url` is `https://<adapter>/go/<sealed link>`, which sends the guest to the quote's own `booking_url`, Hospitable's booking flow, where the guest books and pays |
| `DELETE /v1/connect` | Ends the connection: its token and its booking links stop working, and the tokens of a sign-in are deleted |

Booking is `partner_link` only. The adapter does not offer `bizplug_checkout` or `host_confirms`, and answers `400`
to them, because Hospitable's API has nothing to build them on without guessing: see "Not built, and why".

**Prices and currencies.** Hospitable gives money as integers in the currency's minor unit, counted the ISO 4217
way (its Currencies page: 15000 is 150.00 USD, 50000 is 50,000 JPY). stay/1 counts a minor unit with the digits
`Intl.NumberFormat` gives, and those are not the same everywhere: for some currencies they differ from ISO 4217,
and they changed between Node releases (HUF, COP, IDR and PKR have 2 digits in Node 20 and 23 and none in Node
22.23 and 26). An adapter and BizPlug on different releases would read one signed number a hundred times apart. So
the adapter passes an amount on only in a currency whose digits are the same in ISO 4217 and in its own runtime,
and never in AFN, ALL, AMD, CLF, COP, HUF, IDR, IQD, IRR, KPW, LAK, LBP, MGA, MMK, PKR, RSD, SLL, SOS, SYP, UYI, UYW
or YER. In those, the calendar's open nights carry no price, which BizPlug shows as not open, and a quote is
`unknown`. A price of 0 is left out.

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

**The booking link.** `https://<adapter>/go/<sealed link>` carries its own target, sealed, so only this adapter can
make one. It forwards only to a host in `HOSPITABLE_BOOKING_HOSTS`, checked when the quote is made and again when the
guest opens it, for a day after the quote, and stops when the business disconnects.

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
| What the adapter keeps | The access and refresh tokens Hospitable issued, sealed, in its store, until the business disconnects or they have gone 100 days without a renewal | Nothing: the access token travels sealed inside the connection token |
| A store (`STORE_URL`) | Required, one that survives a restart | Not needed for one instance |

**Personal Access Token.** The listing asks for:

| Field | |
| --- | --- |
| `access_token` | Required. The Personal Access Token, with read and write |
| `property_ids` | Optional. Hospitable property ids (UUIDs), separated by commas, at most 50. Empty offers every listed property with a guest capacity (the first 50 by name) |

BizPlug sends them once, signed, to `POST /v1/connect` and does not keep them. The adapter checks them with
Hospitable and answers a connection token that carries them, sealed (AES-256-GCM, with a key only the adapter has).
BizPlug stores the token and cannot read it; the adapter stores nothing, not the access token, not the connection
token and not a hash of it. A token Hospitable no longer accepts answers `401 unauthorized`, which BizPlug shows on
the business's Integrations tile.

A connection token may be 2,048 characters (stay/1), and a Hospitable access token is long text that does not get
shorter when packed. In the tests a 1,100-character access token fits with 15 property ids and not with 50, and a
1,700-character one fits without a list. What does not fit is refused at connect with a message that says so:
give fewer ids, or leave the list empty to offer every listed property.

**Hospitable sign-in.** BizPlug opens `<base_url>/connect?state=...&return_url=...`. The adapter checks BizPlug's
signed state (its signature, `typ`, listing, expiry, and that the return URL is the one in the state and on
BizPlug's site), accepts each state once, sets a cookie for this attempt in that browser and sends it to
Hospitable's authorization page with a state of its own. Hospitable sends the browser back to
`<base_url>/oauth/callback`; only the browser that started may finish, and an attempt works once. The adapter
exchanges Hospitable's code for tokens, checks them by listing the properties, and sends the browser to BizPlug's
return URL with BizPlug's state and a one-time code. BizPlug exchanges that code at `POST /v1/connect/token` within
10 minutes, once. The tokens of a sign-in that is never handed over go by themselves after 11 minutes.

Access tokens live 12 hours and are renewed 5 minutes early. Hospitable gives a new refresh token on each renewal
and asks integrations to keep the one before as a fallback, so the adapter does. One instance renews at a time: one
call in a process, and one process among those that share the store (a claim of 15 seconds); the others wait up to
5 seconds for the tokens it saves, then answer `503` with `Retry-After`. A 401 on an API call renews once and
retries, and never more than once in 10 minutes. Hospitable's refresh tokens expire after 90 days, so a connection
whose tokens were not renewed for 90 days must be connected again. The adapter keeps a connection's tokens for 100
days after they were last renewed, and every renewal starts those days again: a connection in use goes on, and
tokens that could renew nothing any more do not stay in the store for good.

## Deploy

Node 22.18 or later. TypeScript runs as it is: there is nothing to install and nothing to build. Run it under
something that restarts it (a container platform, systemd).

```bash
npm run keys           # prints ADAPTER_SIGNING_KEY and CONNECTION_SECRET_KEY; put them in your host's secret settings
npm start              # PORT, default 8787
```

| Variable | |
| --- | --- |
| `ADAPTER_BASE_URL` | Required. The public https address, exactly the listing's `base_url`. BizPlug signs requests for it |
| `ADAPTER_SIGNING_KEY` | Required. Ed25519 private key, as `npm run keys` prints it (PKCS8, base64), or PEM, or a JWK. Signs the offers |
| `CONNECTION_SECRET_KEY` | Required. 32 bytes, base64: seals the connection tokens, and so the access tokens in them, and what is kept of a sign-in |
| `STORE_URL` | Required with Hospitable sign-in: `file:./data/adapters.db` for one machine, or `redis://...`, `rediss://...` or `mongodb://...` for several. With Personal Access Tokens, needed only for several instances. See below |
| `HOSPITABLE_CLIENT_ID`, `HOSPITABLE_CLIENT_SECRET` | Vendor credentials from Hospitable's Partner Portal. Set both for Hospitable sign-in; set neither for Personal Access Tokens |
| `HOSPITABLE_BOOKING_HOSTS` | Hosts a booking link may forward a guest to, separated by commas. Default `booking.hospitable.com` |
| `CONNECTION_SECRET_KEY_PREVIOUS` | Older secret keys whose tokens still open, separated by commas ([changing the secret key](../kit/README.md#changing-the-secret-key)) |
| `ADAPTER_KEY_ID` | The `kid` in the key set; default is the key's thumbprint |
| `LISTING_ID` | The listing's `id`: the offers' `node_id`, and the listing BizPlug's signatures and states must name. Default `hospitable` |
| `REQUIRE_SIGNED_READS` | `off` lets the read calls in with the connection token alone. On by default, see below |
| `BIZPLUG_KEYS_URL`, `BIZPLUG_ISSUER` | BizPlug's key set and site. Default `https://www.bizplug.ai/.well-known/bizplug-keys.json` and `https://www.bizplug.ai` |
| `ADAPTER_TEST_MODE` | `on` accepts `BizPlug-Signature: test`, for `bizplug integration test`. Accepted only when `ADAPTER_BASE_URL` is on localhost and `NODE_ENV` is not `production`; anywhere else it also needs `ADAPTER_TEST_MODE_FORCE=on` |
| `HOSPITABLE_API_BASE`, `HOSPITABLE_AUTH_BASE` | Default `https://public.api.hospitable.com/v2` and `https://auth.hospitable.com`. Another address must be https; http is taken only for a stand-in on localhost, by an adapter that is on localhost itself |

There is no `MONGODB_URI` any more, and no database to create. Where `MONGODB_URI` is still set and `STORE_URL` is
not, it is read as the store's address (MongoDB then needs its driver, `npm install mongodb`); the collections of an
earlier version are not used. Connection tokens made by an earlier version do not open: connect again.

The key set is served at `<base_url>/.well-known/jwks.json` (the listing's `jwks_url`). `src/server.ts` runs
`createHospitable` in `src/app.ts`, a fetch-style `Request → Response` handler, on `node:http`. The adapter answers
only plain paths under the path of `ADAPTER_BASE_URL` (`https://stays.adapters.bizplug.ai/hospitable/...`); any
other path answers 404. `<base_url>/connect` answers 404 until both vendor credentials are set.

**The store.** With Personal Access Tokens this adapter needs none: a connection is in its token, a quote in its
offer, a booking link in the link. What it remembers then is small and short-lived: which of BizPlug's signatures
were used (three minutes) and which connections were disconnected. One instance keeps that in memory; several
should share a store, so that a signature is accepted once whichever instance is asked. With Hospitable sign-in the
store also holds each connection's tokens, which Hospitable replaces at every renewal: kept in memory, a restart
would end every connection. So on any address that is not localhost the adapter refuses to start with vendor
credentials and no store that survives a restart, and says which variable to set. One store serves every adapter
you run, in one database with one user ([the store](../kit/README.md#the-store)).

**BizPlug's signature is required on every call.** `stay/1` demands it on connect and book; this adapter also
requires it on the read calls (`/v1/status`, `/v1/units`, `/v1/calendar`, `/v1/quote`). A connection token alone
then opens nothing, whoever holds it, and nobody but BizPlug can make the adapter ask Hospitable. Set
`REQUIRE_SIGNED_READS=off` only when your own monitoring must call the read calls with the token alone.

**BizPlug's key set** (for checking its signatures) is read at the first signed call, again when it is a day old or
names an unknown key, at most once a minute, and by one request however many calls wait. When it cannot be read
again, the set the adapter has is used until it is 72 hours old; after that signed calls answer 503 until it can be
read.

**With the other adapters, in one process.** `node server.mts` in `community/integrations` runs Guesty, Hospitable
and Lodgify together: one port, one pair of keys, one store. Each answers under its id, so `ADAPTER_BASE_URL` is the
address above them (`https://stays.adapters.bizplug.ai`, for `.../hospitable`). `ADAPTERS=hospitable` runs this one
alone at the same address. The [`Dockerfile`](../Dockerfile) there builds that server as a container image, with
nothing installed in it but Node.

The adapter has no rate limit of its own; put it behind a proxy that has one. Each Hospitable call is given 3.5
seconds, because BizPlug waits 8 for a quote and a quote is a calendar and then a quote. Every read call answers
within 7.5 seconds and connect within 18, with a 503 when Hospitable took longer.

A store that cannot be reached at the start stops the start, with a message that never repeats its address. One
that drops later makes calls answer 503 until it is back: no check is skipped, and the adapter does not have to be
restarted.

**Testing a deployment.** `bizplug integration test` needs a connection token, and the CLI does not connect. A
deployment for Personal Access Tokens is tested as the kit says
([BizPlug's conformance test on a deployment](../kit/README.md#deploy)): test mode forced on, a connect call of your
own, the test, test mode off again. A deployment for Hospitable sign-in has no connect call to make by hand: a
connection starts only in a browser that BizPlug sent with a signed state. So test it in two steps. First, before
the vendor credentials are set, the same deployment takes Personal Access Tokens: run the conformance test then,
with the token of a test account. Second, set the vendor credentials, take the test variables away and deploy
again; the sign-in itself is then tried from the BizPlug portal with a test plug-in, once the listing is merged.
`test/oauth.test.ts` walks through the whole sign-in against the stand-in, from BizPlug's state to the exchanged
code.

## What it keeps

Nothing about a guest is written anywhere, and nothing about a guest is sent to Hospitable: BizPlug sends no guest
details on a quote, and a `POST /v1/book` for `partner_link` that carries a guest is not read, stored or passed on.

- **Connections made with a Personal Access Token**: not kept. The access token and the chosen property ids are in
  the connection token, sealed, and BizPlug holds the token. Without `CONNECTION_SECRET_KEY` a token cannot be read;
  without a token the key opens nothing.
- **Connections made by signing in**: the connection token carries nothing secret, only the connection's id. The
  access and refresh tokens Hospitable issued are in the store, sealed for that one entry (a sealed value copied to
  another entry does not open). They are deleted when the business disconnects, and gone by themselves 100 days
  after their last renewal. A copy of the store opens nothing without `CONNECTION_SECRET_KEY`. If the store cannot
  delete them when the business disconnects, the connection is ended all the same and the call answers `503`, so
  BizPlug tells the business to revoke the access in Hospitable too; the log names the entry, and it ends by itself.
- **Quotes and booking links**: not kept. A quote is in its signed offer, a link carries its own target.
- **In the store** (memory unless `STORE_URL` is set), under `hospitable:`:
  - `jti:<hash>`, three minutes: an id of one of BizPlug's signatures, so a signed call works once.
  - `revoked:<connection id>`, for good: a connection that was disconnected. The id is random and says nothing.
  - With sign-in, while a business connects: `state:<hash>` and `returned:<attempt>`, bare markers (a link and an
    attempt work once), and `attempt:<id>`, sealed (a hash of the browser's cookie, and where BizPlug wants the
    browser back), all for the 15 minutes BizPlug's state lasts at most; then `code:<hash>`, sealed, and
    `exchanged:<hash>`, a marker, ten minutes (the one-time code works once).
  - With sign-in, per connection: `oauth:<connection id>`, the sealed tokens, until the business disconnects and
    at most 100 days after their last renewal, and `renewing:<connection id>`, 15 seconds, while one instance
    renews them.
- **In memory only**, per connection: its list of properties, five minutes.

The log has a line at start and, for an error, its type, never its text.

## Tests

```bash
npm test               # against a stand-in Hospitable; never calls Hospitable, needs no network, no store and no install
npm run demo           # the adapter and BizPlug's part, on your machine
npm install            # only for the next line: TypeScript and Node's types
npm run typecheck
```

With the stand-in Hospitable, BizPlug's own conformance run (`bizplug integration test`, `@bizplug/cli`) passes and
marks one "to look at": the offer has no night-by-night `price.breakdown`, so BizPlug's card shows less.
`npm run demo -- --keep` leaves the adapter serving for it. On localhost the offer's booking link is the adapter's
own `http://127.0.0.1` address: `@bizplug/cli` 0.5.3 and later accept that with `--insecure-local`, and an earlier
one reports `booking.direct_booking_url must be https` and, with `--book`, `url must be https`, two failures that
only a local run has. Both listing files pass `bizplug integration check`.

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
   signed offer lives 10 minutes; the adapter's link to `booking_url` forwards for a day.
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
14. **Refresh tokens.** Whether a replaced one works once or for the 60 minutes Hospitable mentions. The adapter
    lets one instance renew at a time and keeps the refresh token before the current one as the fallback Hospitable
    asks for. No endpoint to revoke a grant is published, so disconnecting deletes the tokens here and leaves the
    grant in Hospitable until the host removes the app there. That a refresh token lasts the 90 days Hospitable
    documents: on that figure the adapter drops tokens that went 100 days without a renewal, so if a refresh token
    lasts longer, a connection nobody used for 100 days must connect again where it otherwise would not.
15. **Currencies.** That Hospitable's minor units follow ISO 4217 for every currency (its page names the moneyphp
    library); that a quote is in the calendar's currency (the calendar uses the lead listing's); and that property
    IDs are UUIDs, `per_page=100` works and `check-in` is a local `HH:MM`.
16. **Parent and child properties** (`parent_child`). Each is offered as a unit of its own, on the assumption that
    Hospitable's calendar already closes one when the other is booked.
17. **The length of an access token.** A Personal Access Token travels inside the connection token, which may be
    2,048 characters. How long Hospitable's tokens are was not measured on a real account (see "Two ways to
    connect" for what fits).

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
minutes. `listing/self-hosted/hospitable-self-hosted.json` is an example for a host who runs the adapter for their
own account.

## Licence

MIT. See `LICENSE`.
