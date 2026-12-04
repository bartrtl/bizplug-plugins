# Build an adapter for another booking system

This guide takes you from nothing to a [`stay/1`](../../../integrations/stay-1.md) adapter for a booking system (a PMS) that BizPlug does not reach yet. One command makes an adapter that already works. You then make three files yours, and run the checks that stand in for BizPlug.

You need no access to BizPlug to build and test it: no account, no key and no test plug-in. You need no database, and no host before you deploy in step 9. Everything BizPlug does to an adapter is played on your own machine, with real signatures.

- [What you are building](#what-you-are-building)
- [Before you start](#before-you-start)
- [Step 1: make the adapter](#step-1-make-the-adapter)
- [Step 2: the booking system's API](#step-2-the-booking-systems-api-srcpmsts)
- [Step 3: the stand-in](#step-3-the-stand-in-testhelpersts)
- [Step 4: the connection](#step-4-the-connection)
- [Step 5: the calls](#step-5-the-calls-srcappts)
- [Step 6: what your booking system cannot do](#step-6-what-your-booking-system-cannot-do)
- [Step 7: the real booking system](#step-7-the-real-booking-system)
- [Step 8: BizPlug's conformance test](#step-8-bizplugs-conformance-test)
- [Step 9: deploy and list it](#step-9-deploy-and-list-it)
- [Other ways to connect](#other-ways-to-connect)
- [Security checklist](#security-checklist)
- [When something fails](#when-something-fails)
- [The kit at a glance](#the-kit-at-a-glance)

## What you are building

![A stay/1 adapter between BizPlug and a booking system: BizPlug calls the adapter with a connection token and a signature, the adapter calls the booking system's API with the business's own credentials and answers; a quote is a signed offer. A connection lives in its token, a quote in its offer, a booking in its id.](architecture.svg)

An adapter is a small HTTPS service that you host. When a guest asks a business's plug-in about a stay, BizPlug calls your adapter, your adapter asks the booking system, and it answers in the form the contract fixes. BizPlug has no code for any one booking system, and nothing in BizPlug changes when your adapter appears.

The [kit](README.md) is the part that is the same for every booking system: BizPlug's signature, the routes, the limits, sealed connection tokens, signed offers, booking links, a server. What is left for you is the part that is about your booking system:

| File | What it is |
|---|---|
| `src/pms.ts` | The calls to the booking system's API, and nothing else. |
| `test/helpers.ts` | A stand-in that answers like that API, so the tests and the demo need no account and no network. |
| `src/app.ts` | One function for each `stay/1` call. Most of it stays as the starter wrote it. |

Three exchanges make up everything an adapter does:

```mermaid
sequenceDiagram
    autonumber
    participant B as BizPlug
    participant A as Your adapter
    participant P as Booking system

    Note over B,P: Connect, once for each business
    B->>A: POST /v1/connect with the form's fields, signed
    A->>P: Is this key good? What does the account rent out?
    P-->>A: the account and its rooms
    A-->>B: a connection token (the connection itself, sealed) and a label

    Note over B,P: A guest asks about a stay
    B->>A: GET /v1/units and GET /v1/calendar, each with the token and a signature
    A->>P: rooms, nights
    P-->>A: what is free, at what price
    A-->>B: units, and days priced in minor units
    B->>A: POST /v1/quote for one exact stay
    A->>P: the price of that stay
    P-->>A: the total and what it is made of
    A-->>B: an offer, signed with the adapter's key

    Note over B,P: The guest books
    B->>A: POST /v1/book with the offer and the guest
    Note over A: its own signature? this connection? the same stay? the first time?
    A->>P: make the hold or the request
    P-->>A: its id
    A-->>B: held or requested, with a booking id that carries that id and the total
    B->>A: POST /v1/book/{id}/confirm with the payment
    A->>P: confirm, if the amount is the one that was signed
    A-->>B: confirmed
```

Nothing in these exchanges is looked up in a database of yours. The connection comes back inside its token, the quote inside its offer, the booking inside its id ([why there is no database](README.md#why-there-is-no-database)).

## Before you start

- **Node.js 22.18 or later.** It runs TypeScript as it is: there is no build step and no `npm install`.
- **git**, and the booking system's API documentation. An account there is needed only from [step 7](#step-7-the-real-booking-system) on.

Check first what the booking system's API can do, because that decides what your adapter can offer:

| `stay/1` | The API must be able to | If it cannot |
|---|---|---|
| Units (required) | List what an account rents out, and how many guests each takes | There is no adapter to build. |
| Calendar (required) | Say for each night whether it is free, and what it costs | There is no adapter to build. |
| Quote (required) | Price one exact stay itself: the total for these dates and guests | Answer `unknown` to every quote. Never add a total up from nightly prices: taxes, fees and discounts live in the booking system, and a signed total binds the business. |
| Booking by `host_confirms` | Take a reservation request that the host accepts or declines | Leave the method out ([step 6](#step-6-what-your-booking-system-cannot-do)). |
| Booking by `bizplug_checkout` | Hold a stay for at least 35 minutes, confirm it later, give it back | Leave the method out. |
| Booking by `partner_link` | Nothing: the business gives its own booking page, or the API gives a booking link | Leave the method out. |

## Step 1: make the adapter

```bash
git clone https://github.com/msg2ai/bizplug-plugins
cd bizplug-plugins/community/integrations
node kit/bin/new.ts acme --name "Acme PMS"
```

`acme` is your integration's id: 3 to 40 lower-case letters, digits and single hyphens. It becomes the folder's name, the listing's id and, when several adapters share an address, the path yours answers under. The command copies the kit's [starter](starter/) under that name. It installs nothing and fetches nothing.

```
Made acme: a stay/1 adapter for Acme PMS, 13 files. It answers from a stand-in until you give it Acme PMS's API.
```

Then see it work:

```bash
cd acme
npm run demo
```

```
acme on http://127.0.0.1:38767, with a stand-in for its booking system. Nothing here calls the real one.

Playing BizPlug for http://127.0.0.1:38767 (listing acme)

  ok    key set: 1 key at /.well-known/jwks.json
  ok    a connect without BizPlug's signature is refused (401)
  ok    connect: "Acme PMS: Casa Azul (2 rooms)". The token is 115 characters: the connection itself, sealed. The adapter kept no copy of it.
  ok    the same signature a second time is refused (401)
  ok    a changed token is refused (401)
  ok    status: Acme PMS: Casa Azul (2 rooms)
  ok    units: 2 (Villa Azul, Garden studio)
  ok    calendar villa: 21 of 21 days open, from 240.00 EUR a night
  ok    quote villa, 2027-01-15 to 2027-01-17: 594.00 EUR, signed and verified; pay by bizplug_checkout or host_confirms
  ok    book (bizplug_checkout): held, id UjEwMDEfNTk0MDAfRVVS3cnTUWcS0kQTU7yLtmZUMA
  ok    the same quote booked again answers the same booking: one quote, one booking
  ok    the hold was released again

Everything BizPlug needs answered.
```

That was the whole adapter, on a port of your machine, with BizPlug's part played against it: every request signed the way BizPlug signs, and the quote's signature checked against the adapter's key set. `npm test` runs the 19 tests that say what the adapter promises BizPlug.

So you start from an adapter that passes, and every change you make from here is checked by tests that already pass. What you got:

| | |
|---|---|
| `src/pms.ts`, `test/helpers.ts`, `src/app.ts` | The three files you make yours, in this order. |
| `src/config.ts` | The adapter's id, what its connection tokens start with (`acm_`), and the API's address. |
| `src/server.ts`, `scripts/demo.ts` | The server and the demo, a few lines each. |
| `test/adapter.test.ts` | The promises, as tests. Most never name the booking system and stay as they are. |
| `listing/acme.json` | A draft of the listing file that will describe your adapter to BizPlug. |
| `README.md` | A template: what a business enters, what is kept where, what was never verified. |
| `package.json`, `tsconfig.json`, `.gitignore`, `LICENSE` | `npm run demo`, `dev`, `play`, `test`, `keys`, `start`. MIT, as an open listing needs an open-source licence. |

`--prefix` chooses what the tokens start with, `--author` the name in the licence, `--dir` another folder ([your own repository](#your-own-repository)).

## Step 2: the booking system's API (`src/pms.ts`)

This is the one file that is all about the booking system. Each method is one question the adapter asks. Rewrite the inside of each for your API, write next to it which page of the documentation it comes from, and keep what it answers: then `src/app.ts` hardly changes. Put the API's address in `src/config.ts`.

| Method | Answers | For |
|---|---|---|
| `account()` | Whose account the credentials open, and the one currency its prices are in | connect, status, every price |
| `rooms()` | What can be booked: an id, a name, how many it sleeps | connect, status, units |
| `nights(room, from, to)` | Each night: free or not, its price, a minimum stay | calendar |
| `price(room, stay)` | The total of one stay and what it is made of, or why it cannot be had | quote |
| `reserve(...)` | A hold, or a request to the host | book |
| `reservation(id)`, `confirm(id, payment)`, `cancel(id)` | Where a reservation stands; a hold turned into a booking; a hold given back | the calls after a hold |

The starter's client keeps five rules. Keep them when you rewrite it.

1. **A call ends in one of three ways, and they are kept apart.** The answer. Or the booking system said no and did nothing: `unauthorized` for a 401, `RateLimited` for a 429, `Refused` for any other 4xx. Or nobody knows what it did: no answer in time, a 5xx, an answer that is not JSON. Booking depends on the difference. After a clear no, a quote may be booked again at once. After silence it must wait, or a guest is booked twice.
2. **Every call has a time limit below BizPlug's.** BizPlug waits 8 seconds for a read call and 20 for connect and book, and the kit answers 503 at 7.5 and 18. A quote may make two calls in a row (the account's rooms, then the price), so the starter gives a read 3.5 seconds and a write 12.
3. **A redirect is never followed** (`redirect: "manual"`), so a business's key cannot travel to another address. The API's address goes through `serviceUrl`, which takes only https outside your own machine.
4. **The form of every answer is checked.** What is not as documented fails the call with `upstream_unavailable`. Nothing is guessed, and an amount stays `unknown` until [`toMinor`](#money) has read it.
5. **Nothing of an answer is logged or passed on.** Error messages are your own sentences. The booking system's text may carry a guest's details.

Ask only for what you can pass on: BizPlug takes at most 50 units, and asks for up to 20 calendars at the same moment. The starter reads an account's rooms once a minute for each connection, and all 20 calendar calls wait for that one reading.

## Step 3: the stand-in (`test/helpers.ts`)

`fakePms()` answers `fetch` the way the booking system's API does. Change it together with `src/pms.ts`, from the documentation: the same paths, the same forms, the same refusals, and its oddities too (an amount written as text, a field that is sometimes missing).

- The tests, the demo and the pull request's checks all run on it: no network, no account, no secret.
- `on` lets one test answer any call itself: an error, a slow answer, another form. `calls` and `to(part)` show what the adapter asked.
- `makeApp()` wires the adapter to it and gives you `bizplug`, which calls the adapter as BizPlug does, signature included.

```bash
npm test          # after every change
npm run demo      # the same, as BizPlug would walk through it
```

A stand-in written from documentation proves the adapter against your reading of the documentation. [Step 7](#step-7-the-real-booking-system) proves it against the booking system.

## Step 4: the connection

```ts
export type Connection = {
  apiKey: string;        // what the business gives when it connects
  bookingUrl?: string;   // a choice it made
};
```

Whatever is in this type is the connection. `kit.tokens.issue` seals it into the connection token that BizPlug keeps and cannot open, and every later call brings it back as `conn`. You store nothing, so there is nothing to back up, migrate or leak. A token is at most 2,048 characters, and `issue` refuses a connection that would not fit: keep it to credentials and small choices.

In `connect`:

- **Check before you issue.** Ask the booking system with what the business gave, and refuse with a sentence the business can act on: an unknown key, an account with nothing to offer, prices in a currency that cannot be passed on safely (`priceable`). A connection that could never quote is better refused here than left to fail in a chat.
- **Read the fields your listing names.** The form a business fills in is `connect.fields` in `listing/<id>.json`. BizPlug sends the values once, signed, each at most 2,000 characters, and does not keep them.
- **A web address a business gives is untrusted.** `publicHttps(value, max)` takes only https on a public host name, with no port, user name or password.
- **Give the connection an id** with `kit.tokens.newId()`. Disconnecting ends that id on every instance.

BizPlug calls `GET /v1/status` right after connecting, and disconnects again if that fails. If the booking system signs a business in on its own pages instead of giving a key, see [a sign-in instead of a key](#a-sign-in-instead-of-a-key).

## Step 5: the calls (`src/app.ts`)

One function for each call. What the contract asks of each, and what the kit already does for it:

| Call | The contract asks | The kit gives you |
|---|---|---|
| `GET /v1/status` | `ok`, a `label`, the number of `units`, `billing.state`. Ask the booking system, so that a key which stopped working shows as a 401. | |
| `GET /v1/units` | At most 50. An `id` of letters, digits, `.`, `_` and `-` (64 at most), a `name`, `max_guests`. Plain text, never HTML. | `MAX_UNITS`, `UNIT_ID`, `plain(text, max)` |
| `GET /v1/calendar` | One entry for every day asked, in order, 62 days at most. A day is open only with a price. One currency for a connection. | `kit.read.calendar(url)`, `toMinor`, `asMinor` |
| `POST /v1/quote` | The total of exactly the stay asked, signed, valid 15 minutes at most. A stay that cannot be had is signed too (`unavailable`). `unknown` when you cannot say. | `kit.read.stay(body)`, `kit.offers.draft`, `kit.offers.sign`, `kit.links.mint` |
| `POST /v1/book` | Only an offer you signed, still valid, for the same stay, by a method the offer allows. One offer makes one booking. 409 when the stay was taken. | `kit.offers.read`, `kit.offers.sameStay`, `kit.offers.validUntil`, `kit.read.guest(body)`, `kit.store.add`, `kit.refs.mint` |
| `POST /v1/book/{id}/confirm` | The payment is the amount that was signed. The same call twice confirms once. | `kit.refs.open` |
| `DELETE /v1/book/{id}`, `GET /v1/book/{id}` | A hold given back; where a booking stands. | `kit.refs.open` |

The kit has checked BizPlug's signature, opened the connection token and read the body before your function runs. `kit.read.stay`, `kit.read.calendar` and `kit.read.guest` then check what was asked as the contract defines it, and refuse with a 400 that names the field.

### Money

`stay/1` counts money in whole minor units: 29305 for 293.05 EUR, 594 for 594 JPY.

- `toMinor(amount, currency)` reads what an API gives in the major unit, a number or a text such as `"293.05"`. `asMinor` takes an amount that is in minor units already. `fromMinor` gives the decimal back, for a payment the booking system must record.
- `toMinor` and `asMinor` answer `null` rather than round. An amount with more decimals than its currency has is not an amount you can sign.
- They answer `null` as well for a currency whose minor unit is not the same in every runtime (HUF, COP, IDR, PKR, RSD and others: [`src/money.ts`](src/money.ts) has the list and the reason). BizPlug charges what you signed with its own runtime's digits, and a difference would be a factor of a hundred. `priceable(currency)` says so at connect.
- A `null` means: that calendar day has no price, and that quote answers `unknown`.

Sign the booking system's own total. `breakdown` and `adjustments` only say what it is made of, and when they cannot be read exactly the starter does not quote.

### The offer

`kit.offers.draft(conn, stay)` writes the part of an offer that the contract fixes: who signs it, for which listing, from when until when (ten minutes, unless you say otherwise), for which stay, and a new offer id. You add `property`, `availability`, `price`, `rules` and `booking`, and `kit.offers.sign` signs it.

If the booking system gives a quote id of its own that a reservation must name, hand it over as `kit.offers.draft(conn, stay, { keep: quoteId })`. It travels sealed inside the offer id, and `kit.offers.read(conn, body.offer).kept` gives it back at `/v1/book`. No instance has to remember the quote. The [Guesty adapter](../guesty/src/app.ts) books this way.

A booking link goes through the adapter: `kit.links.mint(conn, target, until)` makes `<base_url>/go/<sealed>`, which forwards a guest to `target` until `until`, and never after the business disconnected. Nobody else can make such a link, so it is not an open redirect. That is why the listing's `booking_hosts` names your adapter's host.

### One quote, one booking

BizPlug may repeat a booking call, and two instances may get it at the same moment. The starter's `book` makes one reservation whatever happens. Its core, shortened:

```ts
const made = `made:${key}`;                                   // key: from kit.offers.read
if (!(await kit.store.add(made, "", MADE_MS))) { /* answer what the first call answered */ }
try {
  r = await client(conn).reserve(/* ... */);
} catch (e) {
  const nothingMade = e instanceof Refused || e instanceof RateLimited || (e instanceof AdapterError && e.code === "unauthorized");
  await (nothingMade ? kit.store.delete(made) : kit.store.set(made, "", RETRY_MS));
  throw e;
}
await setJson(kit.store, made, { method, answer }, MADE_MS);  // a repeat answers the same booking
```

`kit.store.add` is true for exactly one caller, on any number of instances. The claim outlives the quote. It is given back only when the booking system certainly made nothing, and kept for two minutes when nobody knows. An adapter that stops halfway leaves a claim behind, never a second reservation.

### The booking id

`kit.refs.mint(conn, method, [reservationId, total, currency])` makes the id BizPlug is given: the booking system's own id and the signed total, with a tag only your adapter can make for this connection and this method. `kit.refs.open` reads the parts back, or answers null for anyone else's id. So `confirm` needs no record to know what was quoted: it compares the payment's amount and currency with the id's, and a payment that says another amount confirms nothing.

BizPlug repeats `confirm` until it answers `confirmed`. Where your booking system would record a payment twice, claim `paid:<id>` with `kit.store.add` first.

### Errors

Throw, and the kit answers in the contract's error format:

| Throw | When | BizPlug then |
|---|---|---|
| `bad("check_in must be YYYY-MM-DD.")` (400) | The request is wrong. Name the field. | Uses nothing from the answer. |
| `new AdapterError("unauthorized", ...)` (401) | The booking system refuses the business's credentials for good. | Shows the business that the connection must be made again. |
| `new AdapterError("not_found", ...)` (404) | No such unit or booking on this connection. | |
| `new AdapterError("unavailable", ...)` (409) | Only at `/v1/book`: the stay was taken since the quote. | |
| `new AdapterError("upstream_unavailable", ..., retryAfter)` (503) | The booking system did not answer, or answered what you cannot use. | Quotes nothing from the adapter. |

Anything else that is thrown becomes a 503 without its text, and only the error's type is logged.

## Step 6: what your booking system cannot do

The starter offers all three ways to book. Take out what your booking system cannot do, in the code and in the listing together:

| It cannot | Take out |
|---|---|
| Hold a stay for 35 minutes | `bizplug_checkout`: from `methods()`, from the listing's `checkout`, the hold in `book`, and `confirm` and `release`. |
| Take a request for the host | `host_confirms`: from `methods()` and the listing's `checkout`. |
| Make any reservation by API | Both of them. `book` then only answers a quote's link again, `"book"` leaves the listing's `capabilities`, and `bookingState`, `confirm` and `release` leave `createStayApp`. The [Hospitable adapter](../hospitable/) is built this way. |
| Price a stay | `quote` answers `{ state: "unknown", reason }`. Units and the calendar still work. |
| Send guests to a page of the business's own, because guests book on the booking system's pages | The `booking_url` field. Pass the API's own booking link through `kit.links.mint` instead, and say in `mayForward` which hosts it may lead to. |

Change the tests with it: delete the ones for a method you took out, and keep every other one passing.

## Step 7: the real booking system

Until now only your stand-in has answered. Now run the adapter against the booking system, on your machine, with an account of your own:

```bash
npm run dev                                    # the adapter on http://127.0.0.1:8787, with nothing to set
npm run play -- api_key=<a real key>           # in a second terminal: BizPlug's part
npm run play -- api_key=<a real key> --unit <id> --dates 2027-05-10:2027-05-14
```

`play` connects, lists the units, reads a calendar, asks for a signed quote and checks its signature. Compare the homes, the open nights and the total with what the booking system itself shows. Add `--book host_confirms` (or another method) only on an account where a test reservation does no harm: it makes a real request or hold, and a hold is released again.

Where the documentation and the API disagree, correct `src/pms.ts` and the stand-in together, so that the tests keep describing the real thing. Then write in your README's **Not verified** section what you could not run. A booking system's sandbox, a live account and "documentation only" are three different claims.

## Step 8: BizPlug's conformance test

BizPlug's own test is public and needs no account. It runs against an adapter on your machine: the demo kept serving, or `npm run dev`.

```bash
npm run demo -- --keep        # the demo, then it keeps serving and prints a connection token
npx @bizplug/cli integration test http://127.0.0.1:<its port> --insecure-local --token <the token> --book
```

It calls status, units, the calendar (and a 63-day range that must be refused), a quote, an unknown unit and a wrong token, and checks the signed offer the way BizPlug does: the signature against your key set, the lifetime, the stay, the price, the booking methods. With `--book` it also makes a hold or a request, and releases a hold again. Against the starter's demo, version 0.5.1 of the test answers `All 17 checks passed.`

Against the real booking system it is the same command with `npm run dev` and the token `play` printed. `--book` then makes a real hold or request.

`@bizplug/cli` 0.5.3 and later know an adapter on your machine. They take `--listing listing/acme.json` with it and check the listing file and the offer against it (its `node_id`, its `checkout`, the hosts of its links), and they accept the adapter's own `http://127.0.0.1` booking link. An earlier version does neither: with `--listing` it reads the listing's deployed address and reports two failures, and it reports a local booking link as `must be https`. With an earlier version, leave `--listing` out and connect without a booking page.

```bash
npx @bizplug/cli integration check listing/acme.json     # the listing file, as the repository checks it
```

## Step 9: deploy and list it

**Deploy.** Any host that runs Node 22.18 or a container will do. Three variables, as for every adapter on the kit ([Deploy](README.md#deploy) has the rest):

```bash
npm run keys      # prints ADAPTER_SIGNING_KEY and CONNECTION_SECRET_KEY: into your host's secret settings, never a file
npm start         # with those two and ADAPTER_BASE_URL, the public https address
```

Set `STORE_URL` when more than one instance runs, or when something must survive a restart ([the store](README.md#the-store)). Then look at the deployment: `<base_url>/` names the adapter and its key set, and `<base_url>/v1/status` answers 401, because nobody signed the request. To run BizPlug's conformance test against it before a business connects, see [the kit's README](README.md#deploy).

**Finish the listing.** In `listing/<id>.json`: who you are (`partner`), `base_url` and `jwks_url` (`<base_url>/.well-known/jwks.json`), `booking_hosts` (your adapter's host), `checkout` and `capabilities` as step 6 left them, `connect.fields` as `connect` reads them, `source` and `docs_url`. A listing is plain text and says what the integration does. It never says that it is official, certified or endorsed. The draft passes the listing check with its placeholders still in it, so replace every one of them before the pull request.

**Two pull requests** to [msg2ai/bizplug-plugins](https://github.com/msg2ai/bizplug-plugins):

1. **The code:** your folder, `community/integrations/<id>/`, with the draft listing inside it. The pull request may change files in `community/integrations/` only. It is scanned for secret files (`.env`, `.pem`, `.key`) and for text that looks like a key, and your adapter's tests are run, as long as its `package.json` has no `dependencies`.
2. **The listing:** `community/integrations/<id>.json` by itself, once the adapter is deployed and has been run against a real account. The BizPlug team reviews it. After the merge, businesses find the integration in their portal under **Integrations** and connect it themselves.

You host your adapter yourself, at your listing's `base_url`. If you host several, [`server.mts`](../server.mts) and the [`Dockerfile`](../Dockerfile) show how one process serves them all: each answers under `<ADAPTER_BASE_URL>/<id>`, with one pair of keys and one store between them.

## Other ways to connect

### A sign-in instead of a key

Some booking systems sign a business in on their own pages (OAuth) and give no key to type. The contract's `redirect` way of connecting is for them:

- The listing says `"connect": { "kind": "redirect", "url": "<base_url>/connect" }`.
- In `createStayApp`, leave `connect` out. Give `pages`, which serves the start and the return of the sign-in outside `/v1`, and `connectToken`, which hands BizPlug the connection token for a one-time code.
- BizPlug's `state` is checked for you: `kit.signatures.connectState(state, returnUrl)` answers when it ends, or null when it is not BizPlug's, not for your listing, expired, or names a return address that is not BizPlug's own.
- What a sign-in leaves you with (a refresh token) changes at every renewal, so it cannot travel in the connection token. Keep it in the store with `kit.secrets.set`, sealed under a name of its own, and remove it in `disconnected`.
- That needs a store that survives a restart. Refuse to start on a server without one, as `kit.store.durable` says.

The [Hospitable adapter](../hospitable/src/app.ts) does all of this: one attempt for each state, a return accepted only from the browser that started, a code that works once.

### An access token that must be kept

Some APIs want an access token bought with a client id and a secret, and give only a few (Guesty: five a day for each client id). Keep the access token in the store, sealed, under `kit.secrets.name(clientId, clientSecret)`. Every connection and every instance of that account then shares one token, and a copy of the store shows neither the id nor the secret. Require a store that survives a restart. The [Guesty adapter](../guesty/src/app.ts) is the model.

### Your own repository

An open listing needs public source under an open-source licence, and it may live in a repository of your own: only the listing file has to be in BizPlug's. Copy the `kit` folder into your repository (MIT, no dependencies), and run the same command: `node kit/bin/new.ts <id>` makes `<id>/` next to it. `--dir <folder>` puts the adapter elsewhere on the same drive. Its files name the kit by a relative path, so keep the two where they are, or correct the imports when you move one. The kit is not on npm.

### Which adapter to read

| Read | For |
|---|---|
| [starter/](starter/) | The plainest complete adapter: an API key, all three ways to book. |
| [../lodgify/](../lodgify/) | An API key in the token, requests to the host, a business's own booking page with placeholders, a chosen list of properties. |
| [../guesty/](../guesty/) | A client id and secret, an access token kept sealed in the store and shared by an account's connections, holds and requests made from the booking system's own quote. |
| [../hospitable/](../hospitable/) | A sign-in (OAuth) with renewed tokens, the booking system's own quotes and booking links, no reservation by API. |

## Security checklist

The kit does the first half without being asked: BizPlug's signature on every call and each accepted once, sealed tokens with a key derived for each use, links nobody else can make, errors and logs without secrets ([Security](README.md#security)). The second half is yours:

- [ ] The API's address is https and comes from your code or your configuration, never from a request.
- [ ] No call that carries a credential follows a redirect, and every call has a time limit.
- [ ] Only the booking system's own total is signed. Nothing is rounded or added up; otherwise the quote is `unknown`.
- [ ] `book` claims the quote before it reserves, and `confirm` compares the payment with the booking id.
- [ ] Names and descriptions go through `plain`. A guest's details go to the booking system and nowhere else: not into a log, an error or the store.
- [ ] Error messages are your own sentences, never the booking system's text.
- [ ] An address a business gave passed `publicHttps`, and a guest reaches it only through `kit.links.mint`.
- [ ] The repository holds no secret: no `.env`, no key file. `.dev/` is ignored by git.
- [ ] On a deployment that businesses use, `REQUIRE_SIGNED_READS` is not `off` and `ADAPTER_TEST_MODE` is not set.

## When something fails

A refused signature says why, in the 401's message: `BizPlug's request signature was refused: <reason>.`

| You see | Usually |
|---|---|
| `refused: aud` | `ADAPTER_BASE_URL` is not the listing's `base_url`. BizPlug signs for that exact address. |
| `refused: htu` | The address the adapter was called at is not the one BizPlug called: a proxy in front rewrites the path, or `ADAPTER_BASE_URL` has another path. |
| `refused: listing` | The listing's id is not the adapter's. Set `LISTING_ID` when they differ on purpose. |
| `refused: expired` or `iat` | The server's clock is off. A signature lives 60 seconds. |
| `refused: replayed` | The same signature came twice. That is by design: sign each request anew. |
| `refused: test signatures are off` | The conformance test against an adapter that is not in test mode. On your machine use `npm run dev`. |
| `No .../.dev/keys.json` from `play` | `play` signs with the development keys that `npm run dev` makes in the adapter's folder. Start that first, and run `play` there or give it `--keys <folder>`. |
| 401 `Unknown or revoked connection token.` | The token is another adapter's or another deployment's, was disconnected, or `CONNECTION_SECRET_KEY` changed without the old key in `CONNECTION_SECRET_KEY_PREVIOUS`. |
| 400 at connect: the details `do not fit in a connection token` | The `Connection` is over 2,048 characters once sealed. Keep fewer ids in it. |
| A quote answers `unknown` | An amount was not exact, or the currency is not `priceable`. Test `toMinor` with the API's real answer. |
| 503 after 7.5 seconds | Your calls to the booking system together took longer than BizPlug waits. Make fewer for each request. |
| `ADAPTER_BASE_URL is not set` | You ran `npm start` on your machine. Use `npm run dev`. |
| `canonical_domain is "127.0.0.1", expected ...` from the CLI | `--listing` with a CLI before 0.5.3, on a local adapter. Leave `--listing` out. |
| `booking.direct_booking_url must be https` from the CLI, on your machine | A CLI before 0.5.3 and a connection with a booking page: the link is your local adapter's own. Deployed, it is https. |
| Node does not run a `.ts` file | Node is older than 22.18: `node --version`. |

## The kit at a glance

Everything is imported from `kit/src/index.ts`.

| | |
|---|---|
| `loadKitConfig(env, { id, tokenPrefix })`, `serviceUrl` | What every adapter reads from its environment; an https address, or a reason. |
| `createKit<Connection>(cfg, deps)` | The kit for one adapter: everything below that starts with `kit.` |
| `createStayApp(kit, { connect, status, units, calendar, quote, book, ... })` | The routes around your functions. Also `connectToken`, `pages`, `disconnected`, `bookingState`, `confirm`, `release`, `mayForward`, `deadlines`. |
| `main([adapter])`, `demo(adapter, ...)` | The server, with `--dev`; the demo. |
| `kit.tokens.newId()`, `.issue(conn)` | A connection, sealed into its token. |
| `kit.read.stay(body)`, `.calendar(url)`, `.guest(body)` | What BizPlug asked, checked; a 400 that names the field otherwise. |
| `kit.offers.draft(conn, stay, { keep, validMs })`, `.sign(offer)` | An offer's fixed part; the signed envelope. |
| `kit.offers.read(conn, jws)`, `.sameStay`, `.validUntil` | At `/v1/book`: your own offer, for this connection, that signs "available". |
| `kit.links.mint(conn, target, until)` | A `/go` booking link. |
| `kit.refs.mint(conn, kind, parts)`, `.open(conn, kind, id)` | A booking id that carries what you need later. |
| `kit.store.add / get / set / delete`, `getJson`, `setJson` | The little that must be remembered. `add` is true for exactly one caller. |
| `kit.secrets.get / set / name` | The same, sealed: a token the booking system renewed. |
| `kit.revoked(id, { fresh: true })` | Whether a connection was ended, asked of the store now. |
| `toMinor`, `asMinor`, `fromMinor`, `priceable`, `minorDigits` | Money in minor units, or null. |
| `plain`, `cap`, `publicHttps`, `isoSeconds`, `isoDay`, `dayNumber` | Plain text, a public https address, the contract's dates. |
| `MAX_UNITS`, `UNIT_ID`, `CALENDAR_DAYS`, `MAX_TOKEN`, `MAX_BOOKING_ID` | The contract's limits. |
| `AdapterError`, `bad`, `json`, `page` | Errors and answers. |
| `createCaller`, `MemoryKv` | For tests: BizPlug's side, and a store in memory. |

The variables an adapter reads, the stores and development mode are in the [kit's README](README.md). The contract itself is [stay-1.md](../../../integrations/stay-1.md), and it wins wherever this guide and it disagree.
