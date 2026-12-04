/**
 * "Harbour": an imaginary booking system, held in memory, so the example adapter has something to ask. In your
 * adapter this file is your booking system's API client, and nothing else in the example needs to change shape.
 */
export type Room = { id: string; name: string; sleeps: number; bedrooms: number; nightly: number; cleaning: number; minNights: number };
export type Night = { date: string; free: boolean; price: number };
export type Reservation = { id: string; room: string; from: string; to: string; state: "held" | "confirmed" | "cancelled" | "requested"; heldUntil?: number };

const DAY = 86_400_000;
const iso = (n: number) => new Date(n * DAY).toISOString().slice(0, 10);
const dayNo = (s: string) => Date.parse(`${s}T00:00:00Z`) / DAY;

export class Harbour {
  /** Account keys this Harbour knows, each with its rooms. Amounts are in cents. */
  readonly accounts: Record<string, { name: string; currency: string; rooms: Room[] }> = {
    "demo-key": {
      name: "Casa Azul",
      currency: "EUR",
      rooms: [
        { id: "villa", name: "Villa Azul", sleeps: 6, bedrooms: 3, nightly: 24000, cleaning: 6000, minNights: 2 },
        { id: "studio", name: "Garden studio", sleeps: 2, bedrooms: 1, nightly: 9500, cleaning: 2500, minNights: 1 },
      ],
    },
  };
  readonly reservations = new Map<string, Reservation>();
  private next = 1000;
  private readonly now: () => number;

  constructor(now: () => number = Date.now) {
    this.now = now;
  }

  account(key: string) {
    return this.accounts[key] ?? null;
  }

  private taken(room: string, day: number) {
    for (const r of this.reservations.values()) {
      const live = r.state === "confirmed" || r.state === "requested" || (r.state === "held" && (r.heldUntil ?? 0) > this.now());
      if (live && r.room === room && day >= dayNo(r.from) && day < dayNo(r.to)) return true;
    }
    return false;
  }

  /** One entry per night from `from` up to and including `to`. Saturdays cost a fifth more. */
  nights(key: string, roomId: string, from: string, to: string): Night[] | null {
    const room = this.account(key)?.rooms.find((r) => r.id === roomId);
    if (!room) return null;
    const out: Night[] = [];
    for (let n = dayNo(from); n <= dayNo(to); n++) out.push({ date: iso(n), free: !this.taken(roomId, n), price: new Date(n * DAY).getUTCDay() === 6 ? Math.round(room.nightly * 1.2) : room.nightly });
    return out;
  }

  /** A reservation, or null when a night of it is no longer free. */
  reserve(roomId: string, from: string, to: string, state: "held" | "requested", holdMs = 0): Reservation | null {
    for (let n = dayNo(from); n < dayNo(to); n++) if (this.taken(roomId, n)) return null;
    const r: Reservation = { id: `H${this.next++}`, room: roomId, from, to, state, ...(state === "held" ? { heldUntil: this.now() + holdMs } : {}) };
    this.reservations.set(r.id, r);
    return r;
  }
}
