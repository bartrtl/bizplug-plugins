# bizplug-lodgify

An open-source adapter that serves a host's [Lodgify](https://www.lodgify.com) rentals, open nights, nightly rates
and prices to their [BizPlug](https://www.bizplug.ai) plug-in in ChatGPT and Claude. It speaks BizPlug's `stay/1`
contract on one side and Lodgify's Public API on the other. Lodgify is a property management system (PMS) for vacation
rentals.

**Not tested against a live Lodgify account.** Everything here is built from Lodgify's published documentation and
tested against a stand-in made from its schemas. Read "Not verified against a live Lodgify account" before a business
relies on it.

MIT licence. No database, no dependencies, no call to an AI. No guest data is kept.

## Try it

Node 22.18 or later, and nothing else: no install, no account, no database, no keys to make.

```bash
git clone https://github.com/msg2ai/bizplug-plugins
cd bizplug-plugins/community/integrations/lodgify
npm run demo
```

The demo starts the adapter on your machine with a stand-in for Lodgify, then plays BizPlug's part: it connects,
lists the rentals, reads a calendar, gets a signed quote and sends a booking request. Every request is signed the way
BizPlug signs, and the adapter checks it the way it checks BizPlug. Nothing leaves your machine.

```
  ok    a connect without BizPlug's signature is refused (401)
  ok    connect: "Lodgify: 3 rentals in EUR". The token is 164 characters: the connection itself, sealed. The adapter kept no copy of it.
  ok    the same signature a second time is refused (401)
  ok    quote 501-901, 2027-01-15 to 2027-01-17: 293.05 EUR, signed and verified; pay by host_confirms
  ok    book (host_confirms): requested, id NzAwMQ52J4BwT7NDHjCkoFFlHX8
  ok    the same quote booked again answers the same booking: one quote, one booking
```

With a real Lodgify account, still on your machine:

```bash
npm run dev                                   # the adapter on http://127.0.0.1:8787, asking the real Lodgify
npm run play -- api_key=<your Lodgify key>    # in another terminal: BizPlug's part. Add --book host_confirms to send a real enquiry
```

`play` ends with a connection token. BizPlug's own conformance test takes it:

```bash
npx @bizplug/cli integration test http://127.0.0.1:8787 --insecure-local --token <the token>
```

The adapter is built on the [adapter kit](../kit/README.md) next to it, which holds everything that is not about
Lodgify: BizPlug's signature, the sealed tokens, the routes, the server.

## What it does

| stay/1 call | What the adapter does |
| --- | --- |
| `POST /v1/connect` | Checks the business's Lodgify API key by listing its properties, and answers a connection token with the key sealed inside it. Nothing is stored |
| `GET /v1/status` | Answers how many rentals are offered, reading the account again unless it was read in the last minute. `ok` is false when nothing can be offered |
| `GET /v1/units` | One unit per room type of each offered property (at most 50), kept in memory five minutes |
| `GET /v1/calendar` | Lodgify's availability and nightly rates for one room type, at most 62 days. Without either of the two it answers 503 |
| `POST /v1/quote` | Lodgify's own quote for the stay, signed as a Vacation Rental Protocol v0.1 offer. Nothing is stored |
| `POST /v1/book`, `partner_link` | The offer's link, `https://<adapter>/go/<sealed link>`, which forwards to the business's own booking page |
| `POST /v1/book`, `host_confirms` | One enquiry per quote in the host's Lodgify inbox, with the guest's name, email and phone and the quoted price. Its id is Lodgify's enquiry number, tagged for this connection |
| `GET /v1/book/{id}` | What the host did with that enquiry, as Lodgify says it |
| `DELETE /v1/connect` | Ends the connection: its token and its booking links stop working |

`bizplug_checkout` is not offered (see "Not built, and why").

## Mapping

Each choice names the Lodgify documentation page it rests on; the facts themselves are in
[docs/lodgify-api-facts.md](docs/lodgify-api-facts.md).

- **A unit is a room type of a property**, with the id `<property id>-<room type id>`. Lodgify quotes, rates and
  availability are all per room type, and "most rentals on Lodgify have only a single room type id"
  (reference/ratescalendar). A property with several room types gives several units, named `Property: Room type`.
  `max_guests` is the room type's `max_people`; a room type without one is not offered, because a unit must state its
  guests (reference/propertiesapi_v_getallrooms_get).
- **Which properties.** Every property Lodgify marks `is_active`, or exactly the property ids the business gives,
  active or not (reference/getallpropertiesasync). The first 50 properties by name, and the first 50 units.
- **One currency per connection.** BizPlug takes one currency for a plug-in's inventory and blocks a day without a
  price. So a rental is offered only when its property has a currency whose amounts can be passed on (see
  Currencies), and all offered rentals must be in one currency. At connect, rentals in two currencies are refused
  with a message that asks for the property ids of one; a named property without a usable currency is refused by
  name; unnamed ones are left out, and the label says how many ("2 left out: another currency or none").
- **What is kept in memory.** The list of units for `/v1/units` five minutes. A quote or a calendar uses what it
  knows of its unit (its number of guests, currency and name) for up to an hour: from that list, or, when the list is
  older, by reading only the property the unit id names (two Lodgify calls), because listing an account is one call
  per property. So a property removed in Lodgify, or a changed number of guests, can take up to an hour to reach
  quotes, and a rental beyond the first 50 can be quoted by its id although `/v1/units` does not list it.
  Availability, rates and prices are never kept: they are read from Lodgify on every call.
- **Availability** comes from v1 (`/v1/availability/{propertyId}/{roomTypeId}`), because only v1 says that a period's
  end is inclusive and gives `is_available` (reference/get_v1-availability-propertyid-roomtypeid). A day is shown free
  only when it is in a period Lodgify marks `is_available: true` and in no other. A day Lodgify did not answer for is
  shown as not available. A period that cannot be read (`is_available` is not a boolean, its dates are not dates, or
  it is closed for more than three years) makes its days not known: not available in the calendar, `unknown` in a
  quote.
- **The last day of a period that is not available** is treated as not known. Lodgify does not say whether a period's
  days are nights, so that day is either a taken night or the day a guest leaves, which the next guest can arrive on.
  The calendar shows it as not available. A quote that needs that day as a night is `unknown`, unless Lodgify itself
  refuses the stay.
- **Nightly prices** come from v1 (`/v1/rates/calendar`): a date's own rate, else the default rate. A rate has tiers by
  length of stay; the calendar shows the price and the minimum stay of the shortest tier. They are indicative, as
  every calendar price in `stay/1` is. Lodgify gives decimal amounts; they are turned into minor units only when that
  is exact (reference/ratescalendar).
- **A quote is Lodgify's v1 quote** (`/v1/quote/{propertyId}`), because v1 defines `total`: "the final total amount
  payable for the booking, including rent, fees, taxes, and add-ons" (reference/get_v1-quote-propertyid-1). The answer
  is a list, one quote per rate plan. A quote with a warning is not used. Exactly one usable quote is signed; several
  are `unknown`, because Lodgify does not say which plan a guest gets.
- **The total is signed only when its parts add up to it**: `rent`, fees, add-ons and `taxes`, with `discount` taken
  off or already off, and with or without `security_deposit` (the reference leaves both open). The fees, a discount,
  the taxes and a security deposit that is in the total are shown as adjustments. Anything else is `unknown`.
- **Signed "unavailable"** is given in three cases only: more guests than `max_people`; a night inside a period
  Lodgify marks `is_available: false` that is not that period's last day; or Lodgify's own refusal of the quote by one
  of three error names, as an error or as a warning on every rate plan. `MinStayRequired` and `PropertyNotAvailable`
  are in docs/error-codes; `MaxStayExceeded` is only in the OpenAPI definitions. Any other refusal is `unknown`. These
  rest on Lodgify's documentation, not on a live account (see the list below, points 1 and 2).
- **Signed "quoteable"** is given only when all of this holds: Lodgify answered a quote that could be read; every
  night is in a free period and in no other; the rates were read, list a rate for the arrival day, and the stay is
  not shorter than its shortest stay; and the quote is in the connection's currency. When the rates fail, cannot be
  read or list nothing for the arrival day, the answer is `unknown`.
- **Rules**: check-in and check-out hours from the rate settings (reference/ratesettings-v2), and "pets not allowed"
  when the room type says so. "Pets allowed" is never said, because the quote is asked without pets.
- **Guests**: `stay/1` has adults and children. They are sent as Lodgify's `guest_breakdown.adults` and `.children`;
  infants and pets are never sent.
- **Currencies**: an amount is passed on only for a currency the runtime knows (`Intl.supportedValuesOf`), that
  people pay with (not gold, test or "no currency" codes), and whose minor-unit digits are the same in ISO 4217 and in
  `Intl.NumberFormat` on every Node release from 20 to 26 (`src/money.ts`). A rental in any other currency (HUF, COP,
  IDR, PKR, RSD and more) is not offered.
- **Dates**: "today" is the UTC day. A check-in of yesterday (UTC) is accepted, for a rental west of UTC. A date more
  than three years ahead or a year back is refused before Lodgify is asked.

## How guests book

Lodgify's API gives no web address for a property and no booking link for a quote, so the two ways are:

- **On the business's own site (`partner_link`).** Offered only when the business gave its booking page at connect.
  The page may hold `{property_id}`, `{room_type_id}`, `{unit}`, `{check_in}`, `{check_out}`, `{adults}`,
  `{children}` and `{guests}`; a page without placeholders is opened as it is. The offer's link is
  `https://<adapter>/go/<sealed link>`. The link carries its own target, sealed, so only this adapter can make one;
  it forwards only to the host of the page the business gave, for a day, and stops when the business disconnects.
- **A request to the host (`host_confirms`).** Always offered. `POST /v1/book` checks that no night was certainly
  taken since the quote, then creates one enquiry in the host's Lodgify inbox (reference/post_v1-reservation-enquiry-1)
  with the stay, the guests, the guest's name, email and phone, and a `source_text` that says it came from the BizPlug
  plug-in and what was quoted. The host accepts or declines it in Lodgify. Nothing is held and nothing is paid.
- **One quote makes one enquiry, with one exception.** Before it asks Lodgify, the adapter claims the quote in its
  store, and only one call can hold that claim. The same quote booked again answers the same id, also when two calls
  arrive together. An adapter that stops halfway, or cannot record the enquiry it made, leaves the claim behind: the
  quote is then refused, not sent again. The exception: when Lodgify's answer does not say whether the enquiry exists
  (no answer within 12 seconds, a 5xx, an answer without an id), the same quote is refused for two minutes and may
  then be sent again, which can leave two enquiries. When Lodgify clearly made nothing (a 4xx, a refused key, its
  rate limit), the quote can be sent again at once. Several instances hold this together only when they share a
  store (see Deploy).
- **One quote, not one stay.** BizPlug asks for a new quote before every booking, so a guest who asks twice for the
  same stay makes two quotes and two enquiries. The adapter does not join them.
- `GET /v1/book/{id}` answers `requested`, `declined` (the enquiry or the booking it was upgraded to has the status
  Declined or is in Lodgify's trash) or `confirmed` (the enquiry was upgraded to a booking whose status is Booked and
  that is not in the trash, with `reservation_id`). The id is Lodgify's enquiry number with a tag only this adapter
  can make for this connection: another business's token does not open it, and no record is needed to read it.
- `POST /v1/book/{id}/confirm` and `DELETE /v1/book/{id}` answer `400`: a request is not a hold.

## Connect a business

The listing (`listing/lodgify.json`) asks for:

| Field | |
| --- | --- |
| `api_key` | Required. The Public API key of the business's Lodgify account |
| `booking_url` | Optional. The business's own booking page, https, its host written out. Without it guests can only send a request |
| `property_ids` | Optional. Lodgify property ids (numbers), separated by commas, at most 50. Empty offers every active property. All offered rentals must be in one currency |

BizPlug sends them once, signed, to `POST /v1/connect` and does not keep them. The adapter checks them with Lodgify
and answers a connection token that carries them, sealed (AES-256-GCM, with a key only the adapter has). BizPlug
stores the token and cannot read it; the adapter stores nothing, not the key, not the token and not a hash of it. A
token is 164 characters for a connection without a booking page, and a connection that would not fit in the
contract's 2,048 is refused with a message that says what to shorten. Connect answers within 18 seconds or not at
all (BizPlug waits 20).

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
| `CONNECTION_SECRET_KEY` | Required. 32 bytes, base64: seals the connection tokens, and so the Lodgify API keys in them |
| `STORE_URL` | Not needed for one instance. For several: `redis://...`, `rediss://...` or `mongodb://...`, shared by all of them; `file:./data/adapters.db` for one machine. See below |
| `CONNECTION_SECRET_KEY_PREVIOUS` | Older secret keys whose tokens still open, separated by commas ([changing the secret key](../kit/README.md#changing-the-secret-key)) |
| `ADAPTER_KEY_ID` | The `kid` in the key set; default is the key's thumbprint |
| `LISTING_ID` | The listing's `id`: the offers' `node_id`, and the listing BizPlug's signatures must name. Default `lodgify` |
| `REQUIRE_SIGNED_READS` | `off` lets the read calls in with the connection token alone. On by default, see below |
| `BIZPLUG_KEYS_URL`, `BIZPLUG_ISSUER` | BizPlug's key set and site. Default `https://www.bizplug.ai/.well-known/bizplug-keys.json` and `https://www.bizplug.ai` |
| `ADAPTER_TEST_MODE` | `on` accepts `BizPlug-Signature: test`, for `bizplug integration test`. Accepted only when `ADAPTER_BASE_URL` is on localhost and `NODE_ENV` is not `production`; anywhere else it also needs `ADAPTER_TEST_MODE_FORCE=on` |
| `LODGIFY_API_BASE` | Default `https://api.lodgify.com` |

There is no `MONGODB_URI` any more, and no database to create. Where `MONGODB_URI` is still set and `STORE_URL` is
not, it is read as the store's address (MongoDB then needs its driver, `npm install mongodb`); the collections of an
earlier version are not used. Connection tokens made by an earlier version do not open: connect again.

The key set is served at `<base_url>/.well-known/jwks.json` (the listing's `jwks_url`). `src/server.ts` runs
`createLodgify` in `src/app.ts`, a fetch-style `Request → Response` handler, on `node:http`. The adapter answers
only plain paths under the path of `ADAPTER_BASE_URL` (`https://stays.adapters.bizplug.ai/lodgify/...`); any other
path, a path with `//` in it and an absolute address in the request line answer 404. It does not look at the `Host`
header: the proxy in front of it decides which host reaches it.

**The store.** This adapter needs none: a connection is in its token, a quote in its offer, a booking request in its
id. What it remembers is small and short-lived: which of BizPlug's signatures were used (three minutes), which
connections were disconnected, and which quote already became an enquiry (a day). One instance keeps that in memory.
Several instances, or a platform that starts instances by itself, should share a store, so that a signature is
accepted once and a quote makes one enquiry whichever instance is asked. One store serves every adapter you run, in
one database with one user ([the store](../kit/README.md#the-store)). On memory, a restart forgets disconnections:
a disconnected token is then of use only to someone who can also sign as BizPlug.

**BizPlug's signature is required on every call.** `stay/1` demands it on connect and book; this adapter also
requires it on the read calls (`/v1/status`, `/v1/units`, `/v1/calendar`, `/v1/quote`). A connection token alone
then opens nothing, whoever holds it, and nobody but BizPlug can make the adapter ask Lodgify. Set
`REQUIRE_SIGNED_READS=off` only when your own monitoring must call the read calls with the token alone.

**BizPlug's key set** (for checking its signatures) is read at the first signed call, again when it is a day old or
names an unknown key, at most once a minute, and by one request however many calls wait. When it cannot be read
again, the set the adapter has is used until it is 72 hours old; after that signed calls answer 503 until it can be
read.

**With the other adapters, in one process.** `node server.mts` in `community/integrations` runs Guesty, Hospitable
and Lodgify together: one port, one pair of keys, one store. Each answers under its id, so `ADAPTER_BASE_URL` is the
address above them (`https://stays.adapters.bizplug.ai`, for `.../lodgify`). `ADAPTERS=lodgify` runs this one alone
at the same address. The [`Dockerfile`](../Dockerfile) there builds that server as a container image, with nothing
installed in it but Node.

The adapter has no rate limit of its own; put it behind a proxy that has one. Each Lodgify read is given 3.5 seconds
and the one write (creating an enquiry) 12. A quote sends its four Lodgify calls at once (availability, rates, rate
settings, quote); when it does not know the unit any more, two calls for the unit's property come first, also at
once. Every read call answers within 7.5 seconds and connect and book within 18, with a 503 when Lodgify took
longer: BizPlug waits 8 and 20. Calls for one connection that arrive while its account is being listed wait for that
one listing.

A store that cannot be reached at the start stops the start, with a message that never repeats its address. One
that drops later makes calls answer 503 until it is back: no check is skipped, and the adapter does not have to be
restarted.

## What it keeps

Nothing about a business or a guest is written anywhere.

- **Connections**: not kept. The Lodgify API key, the chosen property ids, the currency and the booking page are in
  the connection token, sealed, and BizPlug holds the token. Without `CONNECTION_SECRET_KEY` a token cannot be read;
  without a token the key opens nothing.
- **Quotes and booking links**: not kept. A quote is in its signed offer, a link carries its own target.
- **Booking requests**: not kept. A request's id is Lodgify's enquiry number with a tag. The guest's name, email and
  phone pass through to Lodgify.
- **In the store** (memory unless `STORE_URL` is set), under `lodgify:`:
  - `jti:<hash>`, three minutes: an id of one of BizPlug's signatures, so a signed call works once.
  - `revoked:<connection id>`, for good: a connection that was disconnected. The id is random and says nothing.
  - `request:<hash of the offer id>`, a day: that this quote became an enquiry, with the request's id. No stay, no
    price, no guest.
- **In memory only**, per connection: its units (names, guests, currency) for up to an hour.

## Tests

```bash
npm test               # against a stand-in Lodgify; never calls Lodgify, needs no network, no store and no install
npm run demo           # the adapter and BizPlug's part, on your machine
npm install            # only for the next line: TypeScript and Node's types
npm run typecheck
```

With the stand-in Lodgify, BizPlug's own conformance run (`bizplug integration test`, `@bizplug/cli`) passes and
marks one "to look at": the offer has no night-by-night `price.breakdown`, so BizPlug's card shows less (see "Not
built"). `npm run demo -- --keep` leaves the adapter serving for it. With a booking page, the offer's booking link is
the adapter's own `http://127.0.0.1` address: `@bizplug/cli` 0.5.3 and later accept that with `--insecure-local`,
and an earlier one reports `booking.direct_booking_url must be https`, a failure that only a local run has. Both
listing files pass `bizplug integration check`.

## Not verified against a live Lodgify account

Everything here is read from Lodgify's documentation (docs.lodgify.com, 2 December 2026) and tested against answers
built from its schemas. **No call was made to Lodgify.** To confirm with a real account before a business relies on
it:

1. **Whether an availability period's days are nights.** That decides whether the last day of a period that is not
   available is a taken night or the day a guest leaves. Until it is known, a stay that starts on such a day is never
   quoted (it is `unknown`, or `unavailable` when Lodgify refuses it), and the calendar shows the day as not
   available. When it is known, `DayState` `edge` in `src/mapping.ts` goes one way or the other.
2. **Whether Lodgify's quote checks the stay.** The error names `PropertyNotAvailable`, `MinStayRequired` and
   `MaxStayExceeded` exist, but no page says the quote answers them, as an error or as a warning, nor whether it checks
   advance notice, the booking window, preparation days or days closed to arrival. The adapter checks taken nights and
   the shortest stay itself; a rule that is in neither (a maximum stay, advance notice) would be quoted.
3. **The quote's total.** That `total` is what the guest pays, whether `discount` is already taken off `rent`, whether
   `security_deposit` is in `total`, whether a fee, a tax or the rent can be negative, and what `reservation_deposit`
   means for the guest. Where the parts do not add up, the quote is `unknown`.
4. **Several rate plans.** How often a stay answers more than one usable quote, and which one a guest gets on the
   business's site. Today that is `unknown`.
5. **The quote's parameters.** That `arrival` and `departure` take `YYYY-MM-DD` (they are typed date-time); that
   `roomTypes[0].Id` and `roomTypes[0].guest_breakdown.adults` and `.children` are read as the reference's example
   writes them; that the price counts children; and that leaving out the deprecated `People` changes nothing.
6. **Rates.** That the tier with the lowest `min_stay` is the price and the minimum stay to show; what `min_stay` 0 or
   an absent one means (read as 1); that the default rate has no `date`; and that a date's own rate replaces the
   default instead of adding to it.
7. **Dates and time zones.** That the dates in availability and rates are the property's local days as written (the
   first ten characters are read); and what "today" is for Lodgify (the adapter uses UTC).
8. **Units.** That `is_active` properties are the ones a guest can book; that `max_people` counts adults and children
   together; what an account with more than 1,000 properties needs; and that `units` above 1 (a hotel's rooms) needs
   nothing more than `is_available`.
9. **Currency.** That a quote is in the property's `currency_code`, and that amounts have no more decimals than the
   currency has.
10. **The API key.** Where a host finds it, whether a key can be read-only (creating an enquiry would then fail with
    an error this adapter passes on as `503`), and what a refused key answers (401 is read as "connect again"; 403
    with Lodgify's own error object as "check the key", any other 403 as `503`).
11. **Enquiries.** That an enquiry made through the API shows in the host's inbox with its `source_text`; whether
    Lodgify emails the guest or anyone else when it is created; that `guest_name` with `first_name` alone is accepted;
    whether `phone` has a required form; that the statuses are written `Declined` and `Booked`; and that an enquiry
    or booking in the trash still answers with `is_deleted: true` (it is read as `declined`).
12. **Rate limits.** 600 requests a minute on v1 and 750 on v2 are per what (key, account, address) is not said, nor
    is a `Retry-After` header. A 429 becomes `503` with Lodgify's `Retry-After` when it sends one, else 60 seconds.
    A quote makes four Lodgify calls, a calendar two, listing an account one per property plus one per 50 properties.
13. **Third-party use.** Lodgify "allow[s] a limited number of API Keys" for an integration by an unregistered
    software provider and asks providers to register with its partnership team. Whoever hosts this adapter for other
    businesses should do that first.
14. **The business's site.** That the price a guest sees on the business's own Lodgify site for the same stay is the
    quoted total. Nothing in the API links a quote to that page.

## Not built, and why

- **`bizplug_checkout`** (BizPlug charges the signed total, the adapter holds and then confirms the stay). Lodgify's
  API can create a booking as `Tentative` and later set it `Booked`, but the documentation does not say that a
  tentative booking blocks the calendar or for how long (`stay/1` needs a hold of at least 35 minutes), and it has no
  call that records a payment taken elsewhere, so the booking would stay unpaid in Lodgify. Not built until both are
  known.
- **A booking link made by Lodgify.** Its payment links are for an existing booking, and creating a booking needs the
  guest's details, which `partner_link` does not have. A link that creates a booking when it is opened would also
  create one for every preview of the link.
- **Night-by-night price breakdown** (`price.breakdown`). The v1 quote's per-period prices are not documented well
  enough to read; the total and its adjustments are given.
- **Add-ons, promotion codes, infants and pets.** `stay/1` has no place for them.
- **Webhooks.** Availability, rates and prices are read from Lodgify on every call, so nothing of them is cached.
  What is cached is the list of units and each unit's number of guests, currency and name, for up to an hour; a
  webhook could shorten that, and is not built.

## Publishing

This code is meant for the public repository [msg2ai/bizplug-plugins](https://github.com/msg2ai/bizplug-plugins), in
`community/integrations/lodgify/`. The listing (`listing/lodgify.json` here) is added there by its own pull request,
as `community/integrations/lodgify.json`, once the adapter is deployed at its `base_url` and has been tested with a
real Lodgify account. `listing/self-hosted/lodgify-self-hosted.json` is an example for a host who runs the adapter
for their own account.

## Licence

MIT. See `LICENSE`.
