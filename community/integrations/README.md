# Free partner integrations

One listing file per integration, `<id>.json`, added by pull request. An open-source adapter's code may sit next to it, in `<id>/` (its listing's `source` then points there); it is checked for secret files. How to build and list one: [integrations/README.md](../../integrations/README.md).

## For developers: an adapter on your machine in one command

To run one on your machine you need no database, no account and no install. With Node 22.18 or later:

```bash
git clone https://github.com/msg2ai/bizplug-plugins
cd bizplug-plugins/community/integrations/lodgify
npm run demo
```

The demo runs the adapter with a stand-in for its booking system and plays BizPlug's part against it: it connects, reads the units and a calendar, gets a signed quote and books, every request signed the way BizPlug signs. Nothing leaves your machine.

| | |
| --- | --- |
| [kit/](kit/README.md) | What every adapter shares: BizPlug's signature, sealed connection tokens, signed offers, the routes, a server. Every adapter here is built on it. |
| [kit/GUIDE.md](kit/GUIDE.md) | How to build an adapter for another booking system, from one command to its listing. |
| [guesty/](guesty/README.md), [hospitable/](hospitable/README.md), [lodgify/](lodgify/README.md) | One adapter each. `npm run dev` runs it against the real booking system on your machine, `npm run play` plays BizPlug's part, and `npm test` needs no network. |
| [server.mts](server.mts), [Dockerfile](Dockerfile) | All of them in one process, or one container image: one port, one pair of keys, one store between them. |

**No database per adapter.** A connection is not stored: it travels, sealed, inside the connection token BizPlug holds, and only the adapter can open it. A quote travels in its signed offer and a booking in its id. The little that must be remembered (a signature already used, a booking system's renewed access token) goes to one key-value store that serves every adapter: memory, a file, Redis or MongoDB ([the store](kit/README.md#the-store)).

**BizPlug's signature on every call.** A connection token alone opens nothing: each call must also carry a signature of BizPlug's, made for that one request and accepted once ([security](kit/README.md#security)).

A pull request that changes an adapter here runs that adapter's own tests; one that changes the kit runs them all.

## Build an adapter for another booking system

```bash
cd bizplug-plugins/community/integrations
node kit/bin/new.ts acme --name "Acme PMS"
cd acme
npm run demo
```

The second line makes `acme/`: a complete `stay/1` adapter with its tests, a demo, a draft listing and a README, copied from the kit's starter under your booking system's name. It installs nothing and fetches nothing. The new adapter passes its tests at once, because it answers from a stand-in until you give it the booking system's real API. Three files are then yours to write: the calls to that API, a stand-in for it, and what differs in how a business connects and books.

The [implementation guide](kit/GUIDE.md) goes through it step by step, to a deployed adapter and its listing. You need no access to BizPlug to build and test one: BizPlug's part is played on your machine, and its conformance test is public.

![A stay/1 adapter between BizPlug and a booking system: BizPlug calls the adapter with a connection token and a signature, the adapter calls the booking system's API with the business's own credentials and answers; a quote is a signed offer. A connection lives in its token, a quote in its offer, a booking in its id.](kit/architecture.svg)

## Connecting an adapter: onboarding for a business

The first steps are the same for every adapter:

1. In the BizPlug portal, add a plug-in that is booked by the night (vacation rentals, hotels) and publish it to test. Partner integrations work from plug-in version 0.77.0.
2. Open the plug-in under **My plug-ins**, open **Integrations**, and under **Property management systems (PMS)** open **Partner integrations**.
3. Pick the integration and connect it, as described for each adapter below. BizPlug sends what you enter once, signed, to the adapter. A key you enter is kept readable by neither side: the adapter seals it inside the connection token it answers and keeps no copy, and BizPlug's plug-in server stores that token and cannot open it. Where you sign in at the booking system instead (Hospitable), the adapter keeps the access it was given there, sealed, until you disconnect, and no longer than 100 days after it was last renewed.
4. Press **Check the connection**. Then choose how guests book, where the integration offers more than one way.
5. Ask the plug-in on test for a stay, and check the homes, the open nights and the price against your booking system before you request production.

An adapter that is **not listed yet** cannot be picked in the portal: its listing file is added here only once the adapter is deployed and has been run against a real account. Until then these steps say what connecting will ask for. BizPlug is not affiliated with any of these systems.

### Guesty

Not listed yet: it cannot be connected in the portal. Code and details: [guesty/](guesty/README.md).

**You need**

- A Guesty account that can create an Open API application.
- Listings that are active in Guesty.

**In Guesty**

1. Create an Open API application in Guesty. The adapter's README names the place as Integrations, Guesty Open API, or the Marketplace's Open API page, depending on the account; this path has not been checked against a live account.
2. Copy the application's client ID and its client secret. Guesty shows the secret once.

**In the BizPlug portal**

1. **Guesty client ID** and **Guesty client secret** (required).
2. **Your booking page** (optional): where guests book and pay on your own site. It may use `{unit}`, `{check_in}`, `{check_out}`, `{adults}`, `{children}` and `{guests}`.
3. **Guesty listing IDs** (optional): only these listings, separated by commas. Empty offers every active listing.
4. Press **Connect**. The adapter checks the credentials and the listings with Guesty before it answers.

**How guests book:** On your booking page when you gave one; otherwise on your own checkout with the signed total, or as a request you confirm in Guesty.

**Good to know**

- Guesty gives five access tokens a day per client ID. The adapter asks for one and keeps it for your client ID and secret, so connecting again while it holds one asks Guesty for nothing. After you disconnect, that access token is left to end by itself, within 24 hours.
- Prices in some currencies are left out (the adapter's README lists them): a listing priced in one of them shows no open night, and no total is quoted for it.
- The adapter has not been run against a live Guesty account yet.

### Hospitable

Not listed yet: it cannot be connected in the portal. Code and details: [hospitable/](hospitable/README.md).

**You need**

- For prices that bind: an active Hospitable Direct plan. Without it the plug-in still shows your homes, open nights and the calendar's nightly prices, and no quote.
- Access that covers `property:read`, `calendar:read` and `quote:write`.
- Properties priced in one currency.

**In Hospitable**

1. With the adapter BizPlug hosts: nothing beforehand. You sign in at Hospitable when you connect and approve the access there. This way needs Hospitable's approval of the adapter as a vendor, which is why it is not listed yet.
2. With an adapter you run for your own account: make a Personal Access Token in Hospitable under Apps, API access, Add new, with read and write.

**In the BizPlug portal**

1. With the adapter BizPlug hosts: press **Connect on stays.adapters.bizplug.ai**, sign in at Hospitable and approve. There is nothing to type, and no property IDs to choose: your listed properties with a guest capacity are offered (the first 50).
2. With your own adapter (its own listing file): **Hospitable access token** (required) and **Hospitable property IDs** (optional, separated by commas), then **Connect**. A long list of IDs may not fit beside the access token, and Connect then says so: leave the list empty to offer every listed property (the first 50).

**How guests book:** On Hospitable's own booking link for the quote. The adapter offers no request to the host and no BizPlug checkout.

**Good to know**

- A connection whose tokens were not renewed for 90 days must be connected again.
- Prices in some currencies are left out (the adapter's README lists them): a property priced in one of them shows no open night, and no total is quoted for it.

### Lodgify

Not listed yet: it cannot be connected in the portal. Code and details: [lodgify/](lodgify/README.md).

**You need**

- A Lodgify account with its Public API key.
- Active properties priced in one currency.

**In Lodgify**

1. Copy the Public API key of your Lodgify account.

**In the BizPlug portal**

1. **Lodgify API key** (required).
2. **Your booking page** (optional): where guests book and pay on your own site. It may use `{property_id}`, `{room_type_id}`, `{check_in}`, `{check_out}`, `{adults}`, `{children}` and `{guests}`.
3. **Lodgify property IDs** (optional): only these properties, separated by commas, at most 50. Empty offers your active properties (the first 50 rentals).
4. Press **Connect**.

**How guests book:** On your booking page when you gave one. A request to your Lodgify inbox is always offered: you accept or decline it in Lodgify, and nothing is held or paid before that.

**Good to know**

- The adapter has not been run against a live Lodgify account yet: no listing is published until it has.
