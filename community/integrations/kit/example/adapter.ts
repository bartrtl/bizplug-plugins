/**
 * A complete stay/1 adapter in one file, for an imaginary booking system (harbour.ts). It keeps nothing: the
 * connection travels in its token, the quote in its offer id, the booking in its booking id. Copy this folder,
 * replace Harbour with your booking system's API, and you have an adapter.
 *
 *   node example/server.ts --dev          runs it on http://127.0.0.1:8787, with nothing to set
 *   node bin/play.ts key=demo-key         connects and books as BizPlug would, every request really signed
 */
import { AdapterError, bad, createKit, createStayApp, getJson, json, loadKitConfig, setJson, type AdapterModule, type Conn, type Kit } from "../src/index.ts";
import { Harbour } from "./harbour.ts";

/** A connection: what the business gave when it connected. Sealed inside the connection token, kept nowhere. */
type Connection = { key: string; bookingUrl?: string };

const OFFER_MS = 10 * 60_000;
/** BizPlug's checkout page stays open about 31 minutes, and a hold shorter than 35 is refused. */
const HOLD_MS = 45 * 60_000;
/** How long a quote stays "already booked": longer than the quote itself is valid. */
const CLAIM_MS = 24 * 3600_000;
/** How long a quote stays claimed when the booking system did not say whether it made the reservation. */
const RETRY_MS = 2 * 60_000;
const DAY = 86_400_000;
const seconds = (ms: number) => new Date(ms).toISOString().replace(/\.\d{3}Z$/, "Z");
const dayNo = (v: unknown, name: string) => {
  const n = typeof v === "string" && /^\d{4}-\d{2}-\d{2}$/.test(v) ? Date.parse(`${v}T00:00:00Z`) / DAY : NaN;
  if (Number.isNaN(n) || new Date(n * DAY).toISOString().slice(0, 10) !== v) throw bad(`${name} must be YYYY-MM-DD.`);
  return n;
};
const whole = (v: unknown, min: number, name: string) => {
  if (!Number.isInteger(v) || (v as number) < min || (v as number) > 50) throw bad(`${name} must be a whole number from ${min} to 50.`);
  return v as number;
};

/** The adapter, as server.ts runs it. `made` is told what was built, for tests that want to look inside. */
export const harbourAdapter = (options: { id?: string; harbour?: Harbour; made?: (kit: Kit<Connection>, harbour: Harbour) => void } = {}): AdapterModule => ({
  id: options.id ?? "harbour-example",
  create(env, deps) {
    const cfg = loadKitConfig(env, { id: options.id ?? "harbour-example", tokenPrefix: "hbr" });
    const kit = createKit<Connection>(cfg, deps);
    const harbour = options.harbour ?? new Harbour(kit.now);
    options.made?.(kit, harbour);
    const account = (conn: Conn<Connection>) => {
      const a = harbour.account(conn.key);
      // The booking system no longer knows the key: the connection is over, and BizPlug shows the business why.
      if (!a) throw new AdapterError("unauthorized", "Harbour refused the saved key; connect the account again.");
      return a;
    };
    const stayOf = (body: Record<string, unknown>) => {
      const ci = dayNo(body.check_in, "check_in");
      const co = dayNo(body.check_out, "check_out");
      if (co <= ci || co - ci > 365) throw bad("check_out must be after check_in, at most 365 nights later.");
      return { unit: body.unit, check_in: body.check_in as string, check_out: body.check_out as string, adults: whole(body.adults, 1, "adults"), children: whole(body.children, 0, "children") };
    };
    const methods = (conn: Conn<Connection>) => [...(conn.bookingUrl ? ["partner_link"] : []), "bizplug_checkout", "host_confirms"];

    const handle = createStayApp<Connection>(kit, {
      /** The business's key, checked with the booking system before a token is made. */
      async connect(body) {
        const f = (body.fields ?? {}) as Record<string, unknown>;
        const key = typeof f.key === "string" ? f.key.trim() : "";
        const a = harbour.account(key);
        if (!a) throw bad("Harbour does not know this key.");
        let bookingUrl: string | undefined;
        if (typeof f.booking_url === "string" && f.booking_url.trim()) {
          bookingUrl = f.booking_url.trim();
          if (!/^https:\/\/[a-z0-9.-]+\.[a-z]{2,}(\/[^\s]*)?$/i.test(bookingUrl) || bookingUrl.length > 500) throw bad("booking_url must be an https address.");
        }
        return json(200, { connection_token: kit.tokens.issue({ id: kit.tokens.newId(), key, ...(bookingUrl ? { bookingUrl } : {}) }), label: `Harbour: ${a.name}` });
      },

      async status(conn) {
        const a = account(conn);
        return json(200, { ok: true, label: `Harbour: ${a.name} (${a.rooms.length} rooms)`, units: a.rooms.length, billing: { state: "free" } });
      },

      async units(conn) {
        return json(200, { units: account(conn).rooms.map((r) => ({ id: r.id, name: r.name, max_guests: r.sleeps, bedrooms: r.bedrooms })) });
      },

      async calendar(conn, url) {
        const unit = url.searchParams.get("unit") ?? "";
        const from = url.searchParams.get("from");
        const to = url.searchParams.get("to");
        if (dayNo(to, "to") < dayNo(from, "from") || dayNo(to, "to") - dayNo(from, "from") >= 62) throw bad("from to to, at most 62 days.");
        const room = account(conn).rooms.find((r) => r.id === unit);
        const nights = room && harbour.nights(conn.key, unit, from!, to!);
        if (!room || !nights) throw new AdapterError("not_found", "No such unit on this connection.");
        return json(200, { unit, currency: account(conn).currency, minor_unit: true, days: nights.map((n) => ({ date: n.date, available: n.free, ...(n.free ? { price: n.price } : {}), ...(room.minNights > 1 ? { min_nights: room.minNights } : {}) })) });
      },

      /** The price of one stay, signed. Nothing is written anywhere: what /v1/book needs again is in the offer itself. */
      async quote(conn, body) {
        const a = account(conn);
        const s = stayOf(body);
        const room = a.rooms.find((r) => r.id === s.unit);
        if (!room) throw new AdapterError("not_found", "No such unit on this connection.");
        const made = kit.now();
        const base = {
          kind: "verified_stay_offer",
          protocol_version: "0.1",
          canonical_domain: kit.host,
          node_id: cfg.listingId,
          generated_at: seconds(made),
          valid_until: seconds(made + OFFER_MS),
          request: { check_in: s.check_in, check_out: s.check_out, guests: s.adults + s.children, unit: room.id, adults: s.adults, children: s.children },
          property: { property_id: room.id, name: room.name },
          agent_permission: { may_quote_as_official_direct_offer: true },
        };
        const unavailable = (reason: string) => json(200, { state: "unavailable", offer: kit.offers.sign({ ...base, availability: { available: false, reason }, booking: { checkout: methods(conn) } }) });
        const lastNight = new Date((dayNo(s.check_out, "check_out") - 1) * DAY).toISOString().slice(0, 10);
        const nights = harbour.nights(conn.key, room.id, s.check_in, lastNight)!;
        if (s.adults + s.children > room.sleeps) return unavailable("too_many_guests");
        if (nights.length < room.minNights) return unavailable("below_minimum_stay");
        if (nights.some((n) => !n.free)) return unavailable("dates_unavailable");
        const rent = nights.reduce((sum, n) => sum + n.price, 0);
        const target = conn.bookingUrl ? `${conn.bookingUrl}${conn.bookingUrl.includes("?") ? "&" : "?"}room=${room.id}&from=${s.check_in}&to=${s.check_out}` : null;
        return json(200, {
          state: "quoteable",
          offer: kit.offers.sign({
            ...base,
            offer_id: kit.offers.id(conn),
            availability: { available: true },
            price: { currency: a.currency, agent_total: rent + room.cleaning, minor_unit: true, exact: true, adjustments: [{ label: "Cleaning", amount: room.cleaning }] },
            rules: { check_in_time: "15:00", check_out_time: "11:00" },
            // A link on this adapter's own host, which forwards to the business's page: only this adapter can make one.
            booking: { checkout: methods(conn), ...(target ? { direct_booking_url: kit.links.mint(conn, target, made + 24 * 3600_000) } : {}) },
          }),
        });
      },

      async book(conn, body) {
        const s = stayOf(body);
        // Throws unless the offer is this adapter's own signature, made for this very connection.
        const { offer, key } = kit.offers.read(conn, body.offer);
        const booking = offer.booking as { checkout: string[]; direct_booking_url?: string };
        const method = String(body.method);
        if (!kit.offers.sameStay(offer, s)) throw bad("The stay is not the one quoted.");
        if (!booking.checkout.includes(method)) throw bad("This quote does not allow that method.");
        const expired = kit.offers.validUntil(offer) <= kit.now();
        if (method === "partner_link") {
          if (expired) throw bad("The quote has expired; ask for a new one.");
          return json(200, { state: "redirect", url: booking.direct_booking_url });
        }

        // One quote makes one reservation, however often the call is repeated and on whichever instance. A repeat
        // answers what the first call answered. `add` is true for exactly one caller, and its claim outlives the
        // quote: an adapter that stops halfway leaves the claim behind, never a second reservation.
        const made = `made:${key}`;
        const answered = async () => {
          const before = await getJson<{ method: string; answer: Record<string, unknown> }>(kit.store, made);
          if (!before) return null;
          if (before.method !== method) throw bad("This quote was already booked another way; ask for a new one.");
          return json(200, before.answer);
        };
        const earlier = await answered();
        if (earlier) return earlier;
        if (expired) throw bad("The quote has expired; ask for a new one.");
        if (!(await kit.store.add(made, "", CLAIM_MS))) {
          const meanwhile = await answered();
          if (meanwhile) return meanwhile;
          throw new AdapterError("upstream_unavailable", "This booking is being made; try again shortly.", 5);
        }
        let r: ReturnType<Harbour["reserve"]>;
        try {
          r = harbour.reserve(String(s.unit), s.check_in, s.check_out, method === "bizplug_checkout" ? "held" : "requested", HOLD_MS);
        } catch (e) {
          // The booking system did not say whether it made the reservation (a timeout, a broken answer): the claim is
          // kept for a short while, so a retry cannot book twice, then the quote may be tried again.
          await kit.store.set(made, "", RETRY_MS).catch(() => undefined);
          throw e;
        }
        if (!r) {
          // Certainly nothing was made: the claim is given back.
          await kit.store.delete(made).catch(() => undefined);
          throw new AdapterError("unavailable", "The stay was taken since the quote.");
        }
        const price = offer.price as { agent_total: number; currency: string };
        // The booking id: the booking system's own id and the signed total, tagged for this connection. Nothing to look up later.
        const id = kit.refs.mint(conn, method, [r.id, price.agent_total, price.currency]);
        const answer = method === "bizplug_checkout" ? { state: "held", id, hold_until: seconds(r.heldUntil!) } : { state: "requested", id };
        // If this write fails the claim stays as it is: the reservation exists, and nothing books the quote again.
        await setJson(kit.store, made, { method, answer }, CLAIM_MS).catch(() => console.error(`${cfg.name}: a reservation was made but could not be recorded`));
        return json(200, answer);
      },

      async bookingState(conn, id) {
        const { r } = reservation(conn, id);
        const state = r.state === "cancelled" ? "released" : r.state === "held" && (r.heldUntil ?? 0) <= kit.now() ? "released" : r.state;
        return json(200, { state, id, ...(state === "confirmed" ? { reservation_id: r.id } : {}) });
      },

      /** After BizPlug's checkout was paid. The same call twice confirms once: the second finds it confirmed. */
      async confirm(conn, id, body) {
        const { r, total, currency } = reservation(conn, id, "bizplug_checkout");
        const p = (body.payment ?? {}) as Record<string, unknown>;
        if (p.amount !== total || p.currency !== currency) throw bad("The payment is not the amount that was quoted.");
        if (r.state === "held" && (r.heldUntil ?? 0) > kit.now()) r.state = "confirmed";
        if (r.state !== "confirmed") throw new AdapterError("unavailable", "The hold is over.");
        return json(200, { state: "confirmed", reservation_id: r.id });
      },

      async release(conn, id) {
        const { r } = reservation(conn, id, "bizplug_checkout");
        if (r.state === "confirmed") throw bad("This stay is confirmed; it cannot be released here.");
        r.state = "cancelled";
        return json(200, { state: "released" });
      },
    });

    /** The reservation a booking id names. Only an id this adapter made for this connection opens. */
    function reservation(conn: Conn<Connection>, id: string, only?: string) {
      const parts = (only ? null : kit.refs.open(conn, "host_confirms", id)) ?? kit.refs.open(conn, "bizplug_checkout", id);
      const r = parts ? harbour.reservations.get(parts[0]) : undefined;
      if (!parts || !r) throw new AdapterError("not_found", "No such booking on this connection.");
      return { r, total: Number(parts[1]), currency: parts[2] };
    }

    return { handle, cfg };
  },
});

export const harbourExample = harbourAdapter();
