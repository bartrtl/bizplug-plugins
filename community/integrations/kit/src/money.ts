/**
 * Money as stay/1 counts it (integrations/stay-1.md §1.1): a whole number of the currency's minor unit, whose
 * digits are the ones `Intl.NumberFormat` gives. BizPlug charges a signed total with its own runtime's digits.
 *
 * Those digits are not the same everywhere: for some currencies they differ from ISO 4217, and they have changed
 * between Node releases (HUF, COP, IDR and PKR are 2 digits up to Node 23 and 0 from Node 22.23 and 26; RSD went
 * the other way). An adapter and BizPlug on different releases would then read one signed number a hundred times
 * apart. So an amount is passed on only for a currency whose digits are the same in ISO 4217 and in this runtime and
 * that is not on the list below. For any other currency these functions answer null: a calendar day then has no
 * price, and a quote answers `unknown`, as the contract asks.
 */

/** ISO 4217 minor-unit digits where they are not 2. */
const ISO_DIGITS: Record<string, number> = {
  BIF: 0, CLP: 0, DJF: 0, GNF: 0, ISK: 0, JPY: 0, KMF: 0, KRW: 0, PYG: 0, RWF: 0, UGX: 0, UYI: 0, VND: 0, VUV: 0, XAF: 0, XOF: 0, XPF: 0,
  BHD: 3, IQD: 3, JOD: 3, KWD: 3, LYD: 3, OMR: 3, TND: 3,
  CLF: 4, UYW: 4,
};

/**
 * Never priced, whatever this runtime says, because BizPlug's runtime may say otherwise: the currencies whose `Intl`
 * digits differed from ISO 4217 in a Node release from 20 to 26 (CLDR 43 to 48), and, to be on the safe side, AMD
 * and the unit-of-account codes CLF, UYI and UYW.
 */
const UNSTABLE = new Set(["AFN", "ALL", "AMD", "COP", "HUF", "IDR", "IQD", "IRR", "KPW", "LAK", "LBP", "MGA", "MMK", "PKR", "RSD", "SLL", "SOS", "SYP", "YER", "CLF", "UYW", "UYI"]);

/** No amount beyond this many minor units is passed on: far above any stay, far below where a double loses a unit. */
const MAX_MINOR = 1e12;

/** The digits ISO 4217 gives a currency's minor unit: 2 for EUR, 0 for JPY, 3 for KWD. */
export const minorDigits = (currency: string) => ISO_DIGITS[currency] ?? 2;

const intl = new Map<string, number | null>();

/** The digits this runtime's `Intl` gives a currency (it answers 2 for any code it does not know). */
function runtimeDigits(currency: string): number | null {
  let d = intl.get(currency);
  if (d === undefined) {
    try {
      d = new Intl.NumberFormat("en", { style: "currency", currency }).resolvedOptions().maximumFractionDigits ?? null;
    } catch {
      d = null;
    }
    intl.set(currency, d);
  }
  return d;
}

/** The currencies this runtime knows (ISO 4217, from its CLDR data). */
const KNOWN = new Set<string>(typeof Intl.supportedValuesOf === "function" ? Intl.supportedValuesOf("currency") : []);
/** ISO 4217's X codes that are money people pay with. Every other X code (XAU gold, XTS testing, XXX none) is not. */
const X_MONEY = new Set(["XAF", "XCD", "XCG", "XOF", "XPF"]);

/**
 * True when an amount in this currency can be passed on as stay/1 means it: a currency this runtime knows, that
 * people pay with, whose digits are stable and the same in ISO 4217 and in `Intl`.
 */
export const priceable = (currency: unknown): currency is string =>
  typeof currency === "string" && /^[A-Z]{3}$/.test(currency) && KNOWN.has(currency) && (!currency.startsWith("X") || X_MONEY.has(currency)) && !UNSTABLE.has(currency) && runtimeDigits(currency) === minorDigits(currency);

/**
 * An amount a booking system gives in the currency's major unit (293.05, or the text "293.05") in stay/1's minor
 * units (29305). A discount may be negative. Null when it is not an amount, its currency is not priceable, or it
 * has more decimals than the currency has: a signed total is exact, so nothing is ever rounded here.
 */
export function toMinor(amount: unknown, currency: unknown): number | null {
  if (!priceable(currency)) return null;
  const digits = minorDigits(currency);
  if (typeof amount === "string") {
    // Read digit by digit: a decimal written as text never passes through a binary fraction.
    const m = /^(-?)(\d{1,13})(?:\.(\d{1,9}))?$/.exec(amount.trim());
    if (!m) return null;
    const fraction = m[3] ?? "";
    if (/[1-9]/.test(fraction.slice(digits))) return null;
    const minor = Number(m[2]) * 10 ** digits + Number(fraction.slice(0, digits).padEnd(digits, "0") || "0");
    return minor <= MAX_MINOR ? (m[1] ? -minor : minor) || 0 : null;
  }
  if (typeof amount !== "number" || !Number.isFinite(amount)) return null;
  const scaled = amount * 10 ** digits;
  const minor = Math.round(scaled);
  // A double carries about 15 digits: allow its rounding noise, refuse a real fraction of a minor unit.
  return Math.abs(minor) <= MAX_MINOR && Math.abs(scaled - minor) <= 1e-4 ? minor || 0 : null;
}

/**
 * An amount a booking system already gives in minor units (29305 for 293.05 EUR), as it stands. Null when it is
 * not a whole number, or its currency is not priceable.
 */
export function asMinor(amount: unknown, currency: unknown): number | null {
  return Number.isSafeInteger(amount) && Math.abs(amount as number) <= MAX_MINOR && priceable(currency) ? (amount as number) || 0 : null;
}

/** Minor units back as the decimal a booking system takes (29305 EUR gives 293.05), for a payment it must record. */
export const fromMinor = (minor: number, currency: string) => minor / 10 ** minorDigits(currency);
