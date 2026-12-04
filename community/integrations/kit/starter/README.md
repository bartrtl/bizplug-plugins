# BizPlug adapter for Starter PMS

> **Not connected to Starter PMS yet.** This folder was made with the adapter kit's `new` command. It is a complete
> `stay/1` adapter that passes its tests, but it still talks to the kit's imaginary booking system. It serves
> Starter PMS once `src/pms.ts` calls Starter PMS's real API. The steps are in the kit's
> [implementation guide](../GUIDE.md). Take this note out when that is done.

An open-source adapter that serves a business's Starter PMS rooms, open nights and prices to its BizPlug plug-in,
by BizPlug's [`stay/1` contract](https://github.com/msg2ai/bizplug-plugins/blob/main/integrations/stay-1.md). It
is built on the [adapter kit](../README.md): no database, no dependencies, nothing to build.

## Try it

Node.js 22.18 or later. No account anywhere, no install, nothing to set:

```bash
npm run demo
```

That runs the adapter on your machine with a stand-in for Starter PMS and plays BizPlug's part against it: it
connects, lists the rooms, reads a calendar, gets a signed quote and makes a hold. Every request is signed the way
BizPlug signs it, and nothing leaves your machine.

```bash
npm test                       # what the adapter promises BizPlug, against the stand-in
npm run dev                    # the adapter alone on http://127.0.0.1:8787, with nothing to set
npm run play api_key=<a key>   # in a second terminal: BizPlug's part against it, with a real Starter PMS key
```

## What a business enters

| Field | What it is |
| --- | --- |
| `api_key` | The API key of its Starter PMS account. |
| `booking_url` (optional) | Its own booking page, `https`. With it, a quote also offers a booking link there. |

Write here where in Starter PMS a business finds its key, and what the key must be allowed to do.

## What is kept, and where

| What | Where |
| --- | --- |
| The business's API key and booking page | Sealed inside the connection token, which BizPlug holds. The adapter keeps no copy. |
| A quote | Nowhere: it is in the signed offer. |
| A booking | In Starter PMS. Its id here carries Starter PMS's own id and the signed total. |
| "This quote already became a reservation" | The store, for 24 hours, under a name made from the quote. Nothing of the guest, the stay or the price. |
| A signature that was used, a connection that was disconnected | The store: a signature for about 3 minutes, a disconnection for good. |

Without `STORE_URL` the store is this process's memory, which is right for one instance. The kit's README says
when to give it a file, Redis or MongoDB.

## From Starter PMS to `stay/1`

Fill this in as you write `src/pms.ts`: for each call, which page of Starter PMS's documentation it comes from.

| `stay/1` | Starter PMS |
| --- | --- |
| `POST /v1/connect` | `GET /v1/account` and `GET /v1/rooms`, to check the key |
| `GET /v1/status`, `GET /v1/units` | The same two, read once a minute for each connection |
| `GET /v1/calendar` | `GET /v1/rooms/{id}/nights` |
| `POST /v1/quote` | `GET /v1/rooms/{id}/price`: the total is Starter PMS's own, never added up here |
| `POST /v1/book` | `POST /v1/reservations`: a hold of 45 minutes, or a request |
| `POST /v1/book/{id}/confirm` | `POST /v1/reservations/{id}/confirm` |
| `DELETE /v1/book/{id}` | `DELETE /v1/reservations/{id}` |
| `GET /v1/book/{id}` | `GET /v1/reservations/{id}` |

## Deploy

Three variables, as for every adapter built on the kit ([the kit's README](../README.md), Deploy):
`ADAPTER_BASE_URL`, `ADAPTER_SIGNING_KEY` and `CONNECTION_SECRET_KEY` (`npm run keys` prints new ones). This
adapter adds one, for testing against another address than Starter PMS's own: `STARTER_API_BASE`.

```bash
npm start
```

## Not verified

Say here, plainly, what was never run against a real Starter PMS account. Until `src/pms.ts` is rewritten that is
everything: only the stand-in in `test/helpers.ts` has answered this adapter.

## Licence

MIT. See `LICENSE`.
