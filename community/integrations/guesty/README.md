# bizplug-guesty

An open-source adapter that puts a vacation rental's [Guesty](https://www.guesty.com) listings into its
[BizPlug](https://www.bizplug.ai) plug-in in ChatGPT and Claude: the homes, the open nights and nightly prices, and a
binding price for a stay, quoted by Guesty itself and signed. It speaks BizPlug's `stay/1` contract
(`integrations/stay-1.md` and `stay-1.openapi.json` in
[msg2ai/bizplug-plugins](https://github.com/msg2ai/bizplug-plugins)) on one side and Guesty's Open API on the other,
so BizPlug needs no Guesty code of its own.

**Not tested against a live Guesty account.** Everything here is built from Guesty's published reference and tested
against recorded answers. Read "Not verified against a live Guesty account" before a business relies on it.

BizPlug and this project are not affiliated with, endorsed by or sponsored by Guesty. "Guesty" is Guesty's trademark,
used here only to say which system the adapter reads.

MIT licence. No database, no dependencies, no call to an AI. No guest data is kept.

## Try it

Node 22.18 or later, and nothing else: no install, no account, no database, no keys to make.

```bash
git clone https://github.com/msg2ai/bizplug-plugins
cd bizplug-plugins/community/integrations/guesty
npm run demo
```

The demo starts the adapter on your machine with a stand-in for Guesty, then plays BizPlug's part: it connects,
lists the listings, reads a calendar, gets a signed quote, holds the stay for BizPlug's checkout and releases the
hold again. Every request is signed the way BizPlug signs, and the adapter checks it the way it checks BizPlug.
Nothing leaves your machine.

```
  ok    a connect without BizPlug's signature is refused (401)
  ok    connect: "Guesty: 1 listing". The token is 155 characters: the connection itself, sealed. The adapter kept no copy of it.
  ok    the same signature a second time is refused (401)
  ok    a changed token is refused (401)
  ok    quote 66afac773445df0013074d3b, 2027-01-15 to 2027-01-17: 311.08 USD, signed and verified; pay by bizplug_checkout or host_confirms
  ok    book (bizplug_checkout): held, id NjVmMGMwZGUwMDAwMDAwMDAwMDAwMDAxHzMxMTA4H1VTRB8xNzk2Mzk0ODkyIx1rFVwndUZA1fvbZtIRow
  ok    the same quote booked again answers the same booking: one quote, one booking
  ok    the hold was released again
```

With a real Guesty account, still on your machine:

```bash
npm run dev                                                    # the adapter on http://127.0.0.1:8787, asking the real Guesty
npm run play -- client_id=<client id> client_secret=<secret>   # in another terminal: BizPlug's part
```

Guesty gives a client id five access tokens a day. The adapter asks for one and keeps it for the client id and its
secret, so connecting again, as `play` does on every run, asks Guesty for nothing while `npm run dev` runs. A
restart forgets it unless there is a store: `STORE_URL=file:./.dev/guesty.db npm run dev` keeps it in a file.
`play` ends with a connection token; `npm run play -- --token <the token>` uses it again without connecting. Add
`--book host_confirms` or `--book bizplug_checkout` only on a test listing: both make a real reservation in Guesty.
BizPlug's own conformance test takes the same token:

```bash
npx @bizplug/cli integration test http://127.0.0.1:8787 --insecure-local --token <the token>
```

The adapter is built on the [adapter kit](../kit/README.md) next to it, which holds everything that is not about
Guesty: BizPlug's signature, the sealed tokens, the routes, the server.

## What it does

| stay/1 call | Guesty Open API |
| --- | --- |
| `POST /v1/connect` | `POST /oauth2/token` with the business's client id and secret, unless an access token for them is already kept; then `GET /v1/listings`. Answers a connection token with the id, the secret, the chosen listings and the booking page sealed inside it. The access token Guesty gave is kept, sealed, in the store |
| `GET /v1/status` | Listings again, unless they were read in the last minute; `billing.state` is always `free` |
| `GET /v1/units` | `GET /v1/listings` (active, listed listings, or the ones the business chose; first 50 by name), kept in memory five minutes |
| `GET /v1/calendar` | `GET /v1/availability-pricing/api/calendar/listings/{id}` (availability by status, or by allotment for a multi-unit listing; price, minimum nights, closed to arrival and departure) |
| `POST /v1/quote` | The calendar first (booked nights, minimum stay, closed to arrival or departure and too many guests answer a signed `unavailable`, with up to three nearby stays), then `POST /v1/quotes` with the listing's terms kept (`ignoreCalendar`, `ignoreTerms`, `ignoreBlocks` false). The cheapest applicable rate plan becomes a VRP v0.1 offer signed with Ed25519, valid 10 minutes. Nothing is stored |
| `POST /v1/book`, `partner_link` | No Guesty call: the offer's `direct_booking_url` is `https://<adapter>/go/<sealed link>`, which sends the guest to the business's own booking page with the stay filled in |
| `POST /v1/book`, `host_confirms` | `POST /v1/reservations-v3/quote` with status `inquiry`: the host confirms in Guesty |
| `POST /v1/book`, `bizplug_checkout` | The same with status `reserved` for 12 hours (`reservedUntil: 12`): a real hold in Guesty's calendar |
| `GET /v1/book/{id}` | `GET /v1/reservations-v3?reservationIds[]=`: what became of the hold or the request, as Guesty says it now |
| `POST /v1/book/{id}/confirm` | `PUT /v1/reservations-v3/{id}/status` `confirmed`, then `POST /v1/payments/record` (method `OTHER`, the BizPlug checkout reference in the note) |
| `DELETE /v1/book/{id}` | `PUT /v1/reservations-v3/{id}/status` `canceled`, for a hold nobody paid |
| `DELETE /v1/connect` | Ends the connection: its token and its booking links stop working at once. Nothing is asked of Guesty; its access token for the client id ends by itself (see below) |

Prices: Guesty gives major units (116.4 USD); the adapter answers minor units (11640). A currency's minor unit is
its digits as `Intl.NumberFormat("en", { style: "currency", currency }).resolvedOptions().maximumFractionDigits`
gives them (2 for USD and EUR, 0 for JPY, 3 for KWD), the definition stay/1 uses. The calendar and the quote are in
the listing's currency; when Guesty quotes a rate plan in another currency than the calendar's, the quote answers
`unknown` rather than a total in the wrong money. For a few currencies that number of digits is not the same in
every JavaScript runtime (HUF, COP, IDR, PKR, RSD and the others in the kit's [`src/money.ts`](../kit/src/money.ts)),
and BizPlug charges a signed total with its own runtime's digits. A listing in one of them is never priced: its
calendar days carry no price, so no night shows as open, and its quotes answer `unknown`, as the contract asks.
Times in an offer are UTC, to the second, ending in `Z`.
The quote's total is the sum of the guest's invoice items (accommodation, cleaning, fees, taxes); each item other
than the accommodation fare is an `adjustment`, and the nights come from the accommodation fare's breakdown.

Rules in the offer: check-in and check-out times and pets, only as the listing states them. No refund schedule:
Guesty names a cancellation policy (`moderate`) but the API does not give its rows, and the adapter will not guess.

## How guests book

- **On the business's own site (`partner_link`).** Offered only when the business gave its booking page at connect.
  The offer's link is `https://<adapter>/go/<sealed link>`. The link carries its own target, sealed, so only this
  adapter can make one; it forwards only to the host of the page the business gave (which may not hold a
  placeholder), never to an address from the request, for a day, and stops when the business disconnects.
- **A request to the host (`host_confirms`).** An inquiry in the host's Guesty, with the guest's name, email and
  phone. The host confirms or declines it there. Nothing is held and nothing is paid.
- **BizPlug's checkout (`bizplug_checkout`).** The stay is held in Guesty's calendar. stay/1 asks for a hold of at
  least 35 minutes and Guesty's only shorter holds are 10, 15 and 30 minutes, so the hold is 12 hours, and BizPlug
  releases it with `DELETE /v1/book/{id}` when the payment fails or its page expires. `hold_until` is counted from
  before Guesty is asked, so it never ends later here than it does in Guesty.
- **A booking's id needs no record.** It is Guesty's own reservation id with a tag only this adapter can make for
  this connection. A hold's id also carries the signed total, its currency and the hold's end. Another business's
  token does not open it, and a changed one opens nothing.
- **One quote makes one booking, with one exception.** Before it asks Guesty, the adapter claims the quote in its
  store, and only one call can hold that claim. The same quote booked again answers the same id, also when two calls
  arrive together and also after the quote's ten minutes; booked again by the other method, it is refused. An
  adapter that stops halfway, or cannot record the reservation it made, leaves the claim behind: the quote is then
  refused, not sent again. The exception: when Guesty's answer does not say whether the reservation exists (no
  answer within 15 seconds, a 5xx, an answer without an id), the same quote is refused for two minutes and may then
  be sent again, which can leave two reservations. When Guesty clearly made nothing (a 4xx, a refused access, its
  rate limit), the quote can be sent again at once; after a 4xx the adapter looks at the calendar and answers
  `unavailable` when the stay was taken since the quote.
- **A payment confirms the amount that was signed, once.** `POST /v1/book/{id}/confirm` compares the payment's
  amount and currency with the total inside the hold's id, which the adapter put there from the offer it signed. A
  payment that says anything else confirms nothing. One instance confirms a hold at a time (a claim in the store of
  two minutes), and what is written about the payment makes the same call asked again answer the same confirmation
  without touching Guesty. A hold belongs to the first payment reported for it: another payment is refused.
  Guesty's payment record takes no key that would make a repeat harmless, so a record whose answer never arrived is
  made again when BizPlug asks again; its note names the payment, so the host can see it is the same one.
- **Releasing.** `DELETE /v1/book/{id}` cancels a hold nobody paid. A hold a payment was reported for is not
  released, and one the host confirmed in Guesty by hand is left to the host.
- **One quote, not one stay.** BizPlug asks for a new quote before every booking, so a guest who asks twice for the
  same stay makes two quotes and can make two reservations. The adapter does not join them.

## Guesty's limits, and what the adapter does about them

- **Five access tokens a day per client id** (a token lives 24 hours). So a token is asked for once and kept for
  the client id and its secret, not for one connection: sealed, in the store every instance shares, used by every
  connection made with those credentials, reused until 5 minutes before it ends, and renewed by one instance at a
  time with one request however many calls wait. Connecting again, a second plug-in on the same Guesty account, or
  a connect that was refused for a wrong listing id and tried again: none of them asks Guesty for another token. A
  401 that is about the token is retried once with a new token, never more than once in 10 minutes. No token is
  asked for a connection that was disconnected. Kept in memory, every restart would spend one of the five, so on
  any address that is not localhost the adapter refuses to start without a store that survives a restart, and says
  which variable to set.
- **Guesty answers 401 for some refusals that are not about the token** (a quote the calendar does not allow), so a
  401 counts as a token problem only when its body says so, and the calendar is checked before quoting.
- **Rate limits:** a Guesty 429 becomes stay/1's `503 upstream_unavailable` with Guesty's `Retry-After`. Listings are
  kept in memory 5 minutes per connection.

## Guest messages from Guesty

Creating a reservation (an inquiry, or a hold for BizPlug's checkout), confirming it and cancelling a hold are
reservation events in Guesty, and **Guesty automations the business has set up may message the guest on them**
(an inquiry reply, a booking confirmation, a cancellation notice). Guesty's Open API documents no flag to keep a
reservation created or cancelled through it from triggering automations [verify with Guesty], so the adapter sends
none. A business that does not want a guest messaged when an unpaid hold is released should limit its automations
to the `confirmed` status, or to channels other than direct or manual reservations. Reservations are created with
`origin: "BizPlug"`, which automations can filter on [verify].

## Connect a business

The listing (`listing/guesty.json`) asks for:

| Field | |
| --- | --- |
| `client_id`, `client_secret` | Required. From an Open API application the business creates in Guesty (Integrations > Guesty Open API, or the Marketplace's Open API page, depending on the account) **[verify the menu path]**. Guesty shows the secret once |
| `booking_url` | Optional. The business's own booking page, https, its host written out. Placeholders `{unit}` (the Guesty listing id), `{check_in}`, `{check_out}`, `{adults}`, `{children}` and `{guests}` are filled in; without placeholders the stay is added as query parameters. Without a booking page, the plug-in offers BizPlug's checkout or a request the host confirms, not a link |
| `listing_ids` | Optional. Guesty listing ids, separated by commas, at most 50. Empty offers every active, listed listing (the first 50 by name) |

BizPlug sends them once, signed, to `POST /v1/connect` and does not keep them. The adapter checks the credentials
with Guesty (one of the day's five tokens, unless one is already kept for them) and the listings, and answers a
connection token that carries all four, sealed (AES-256-GCM, with a key only the adapter has). BizPlug stores the
token and cannot read it; the adapter stores no connection, not the secret, not the token and not a hash of it.
With a client id of 20 characters and a secret of 64, the token is about 240 characters, 340 with a booking page
and 1,380 with 50 listing ids as well. A connection that would not fit in the contract's 2,048 characters is
refused with a message that says what to shorten, before Guesty is asked for anything.

When an access token is already kept for exactly this client id and secret, connecting asks Guesty for the listings
with it and for no new token. So the two are known to have worked within the last 24 hours, not at this moment: a
secret that was renewed in Guesty since then still connects here until that access token ends, and the connection
then answers `401` with a message to connect again.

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
| `CONNECTION_SECRET_KEY` | Required. 32 bytes, base64: seals the connection tokens, and so the Guesty client secrets in them, and Guesty's access tokens in the store |
| `STORE_URL` | Required: `file:./data/adapters.db` for one machine, or `redis://...`, `rediss://...` or `mongodb://...` for several, shared by all of them. See below |
| `CONNECTION_SECRET_KEY_PREVIOUS` | Older secret keys whose tokens still open, separated by commas ([changing the secret key](../kit/README.md#changing-the-secret-key)) |
| `ADAPTER_KEY_ID` | The `kid` in the key set; default is the key's thumbprint |
| `LISTING_ID` | The listing's `id`: the offers' `node_id`, and the listing BizPlug's signatures must name. Default `guesty` |
| `REQUIRE_SIGNED_READS` | `off` lets the read calls in with the connection token alone. On by default, see below |
| `BIZPLUG_KEYS_URL`, `BIZPLUG_ISSUER` | BizPlug's key set and site. Default `https://www.bizplug.ai/.well-known/bizplug-keys.json` and `https://www.bizplug.ai` |
| `ADAPTER_TEST_MODE` | `on` accepts `BizPlug-Signature: test`, for `bizplug integration test`. Accepted only when `ADAPTER_BASE_URL` is on localhost and `NODE_ENV` is not `production`; anywhere else it also needs `ADAPTER_TEST_MODE_FORCE=on` |
| `GUESTY_API_BASE`, `GUESTY_TOKEN_URL` | Default `https://open-api.guesty.com` and its `/oauth2/token` |

There is no `MONGODB_URI` any more, and no database to create. Where `MONGODB_URI` is still set and `STORE_URL` is
not, it is read as the store's address (MongoDB then needs its driver, `npm install mongodb`); the collections of an
earlier version are not used. Connection tokens made by an earlier version do not open: connect again.

The key set is served at `<base_url>/.well-known/jwks.json` (the listing's `jwks_url`). Rotate the signing key by
deploying a new one: offers live 10 minutes, so there is little to wait for. `src/server.ts` runs `createGuesty` in
`src/app.ts`, a fetch-style `Request → Response` handler, on `node:http`. The adapter answers only plain paths under
the path of `ADAPTER_BASE_URL` (`https://stays.adapters.bizplug.ai/guesty/...`); any other path answers 404.

**The store.** A connection is in its token, a quote in its offer, a hold or a request in its id: none of them is
stored. What is: Guesty's access token per client id (see Guesty's limits), which quote already became a booking
(a day), and that a hold's payment was recorded. They fit one key-value store, and a small one: a SQLite file for
one machine, Redis or MongoDB for several instances. One store serves every adapter you run, in one database with
one user ([the store](../kit/README.md#the-store)). On localhost the adapter runs on memory, and says at the start
what that costs.

**BizPlug's signature is required on every call.** `stay/1` demands it on connect and book; this adapter also
requires it on the read calls (`/v1/status`, `/v1/units`, `/v1/calendar`, `/v1/quote`). A connection token alone
then opens nothing, whoever holds it, and nobody but BizPlug can make the adapter ask Guesty. Set
`REQUIRE_SIGNED_READS=off` only when your own monitoring must call the read calls with the token alone.

**BizPlug's key set** (for checking its signatures) is read at the first signed call, again when it is a day old or
names an unknown key, at most once a minute, and by one request however many calls wait. When it cannot be read
again, the set the adapter has is used until it is 72 hours old; after that signed calls answer 503 until it can be
read.

**With the other adapters, in one process.** `node server.mts` in `community/integrations` runs Guesty, Hospitable
and Lodgify together: one port, one pair of keys, one store. Each answers under its id, so `ADAPTER_BASE_URL` is the
address above them (`https://stays.adapters.bizplug.ai`, for `.../guesty`). `ADAPTERS=guesty` runs this one alone
at the same address. The [`Dockerfile`](../Dockerfile) there builds that server as a container image, with nothing
installed in it but Node.

The adapter has no rate limit of its own; put it behind a proxy that has one. Each Guesty read is given 7 seconds
and each write 15. Every read call answers within 7.5 seconds and connect, book, confirm and release within 18,
with a 503 when Guesty took longer: BizPlug waits 8 and 20.

A store that cannot be reached at the start stops the start, with a message that never repeats its address. One
that drops later makes calls answer 503 until it is back: no check is skipped, and the adapter does not have to be
restarted.

## What it keeps

Nothing about a guest is written anywhere: a guest's name, email and phone pass through to Guesty on a booking.

- **Connections**: not kept. The client id and secret, the chosen listing ids and the booking page are in the
  connection token, sealed, and BizPlug holds the token. Without `CONNECTION_SECRET_KEY` a token cannot be read;
  without a token the key opens nothing.
- **Quotes and booking links**: not kept. A quote is in its signed offer, a link carries its own target.
- **Holds and requests**: not kept. A booking's id is Guesty's reservation id with a tag, and for a hold the signed
  total and the hold's end.
- **In the store** (memory on localhost unless `STORE_URL` is set), under `guesty:`:
  - `jti:<hash>`, three minutes: an id of one of BizPlug's signatures, so a signed call works once.
  - `revoked:<connection id>`, for good: a connection that was disconnected. The id is random and says nothing.
  - `token:<name>`, until it ends (24 hours at most): Guesty's access token for one client id and secret, sealed.
    The name is made from the two with the adapter's key, so it shows neither and a guess cannot be tested against
    it. Every connection made with those credentials uses the entry, so it is not deleted when one of them
    disconnects: it ends by itself, 24 hours at most after Guesty gave it, and nothing can use it without the
    client id and the secret. `renewing:<name>`, 15 seconds, while one instance asks Guesty for a new token.
  - `made:<hash of the offer id>`, a day: that this quote became a booking, with the booking's id, sealed. No stay,
    no price, no guest.
  - `paid:<hash>`, 400 days: that a payment was reported for a hold, sealed: a hash of the payment's reference,
    whether Guesty has it, and Guesty's confirmation code. `busy:<hash>`, two minutes, while one instance confirms
    or releases that hold.
- **In memory only**: per connection its listings, five minutes; per client id and secret the access token while
  it is good.

The log has a line at start and, for an error, its type, never its text.

## Tests

```bash
npm test               # against recorded Guesty answers (test/fixtures); never calls Guesty, needs no network, no store and no install
npm run demo           # the adapter and BizPlug's part, on your machine
npm install            # only for the next line: TypeScript and Node's types
npm run typecheck
```

With the stand-in Guesty, BizPlug's own conformance run (`bizplug integration test --book`, `@bizplug/cli`) passes
all 17 of its checks, with nothing marked "to look at". `npm run demo -- --keep` leaves the adapter serving for it.
With a booking page, the offer's booking link is the adapter's own `http://127.0.0.1` address: `@bizplug/cli` 0.5.3
and later accept that with `--insecure-local`, and an earlier one reports `booking.direct_booking_url must be
https`, a failure that only a local run has. The listing file passes `bizplug integration check`.

## Not verified against a live Guesty account

Read from Guesty's Open API reference (open-api-docs.guesty.com) and tested against recorded answers. **No call was
made to Guesty.** Marked `[verify]` in the code, and to confirm with a sandbox account before a business relies on
it:

- the calendar's envelope (`{ data: { days } }`), the reservations list's envelope, and `ids` as comma-separated;
- the guest total as the sum of `invoiceItems` (on a listing with exclusive taxes);
- the body of a token 401 compared with a refusal 401;
- whether an access token goes on working when Guesty gives another for the same client id (the adapter keeps one
  per client id and secret, so it holds either way), and whether renewing an application's secret ends a token
  already given;
- a guest without a phone (`phones: []`) and a one-word name (`lastName: "-"`) on a reservation;
- that a `reserved` reservation releases its nights when its 12-hour `reservedUntil` passes;
- that a reservation's id is short, plain text (24 letters and digits are expected; one longer than 40 characters,
  or with anything but letters, digits, `_` and `-`, is refused, because the booking id carries it);
- what the reservations list answers for an id it does not have (a booking whose reservation is not in the answer
  reads as `released` for a hold and `declined` for a request);
- how long an access token and a client secret are (both travel or are kept sealed; a connection that does not fit
  in a 2,048-character token is refused at connect);
- whether automations can be kept from running on reservations created or cancelled through the API.

## Publishing

This code lives in the public repository [msg2ai/bizplug-plugins](https://github.com/msg2ai/bizplug-plugins), in
`community/integrations/guesty/`, next to where its listing goes (`community/integrations/guesty.json`). The listing
(`listing/guesty.json` here) is added by its own pull request once the adapter is deployed and has been tested with
a real Guesty account: its `base_url`, `jwks_url` and `booking_hosts` name the deployed host, and a merged listing
is offered to businesses within minutes.

## Licence

MIT. See `LICENSE`.
