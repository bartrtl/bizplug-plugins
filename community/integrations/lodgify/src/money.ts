/**
 * Lodgify gives money as decimal numbers in the currency's major unit (docs.lodgify.com: `Money` is a decimal,
 * example 123.45). stay/1 counts a minor unit with the digits `Intl.NumberFormat` gives (stay-contract §1.1), and
 * BizPlug reads a signed total with its own runtime's.
 *
 * Those digits are not the same everywhere: for some currencies they differ from ISO 4217, and they have changed
 * between Node releases (HUF, COP, IDR and PKR are 2 digits up to Node 23 and 0 from Node 22.23 and 26; RSD went
 * the other way). An adapter and BizPlug on different releases would then read one signed number a hundred times
 * apart. So an amount is passed on only for a currency whose digits are the same in ISO 4217 and in this runtime and
 * that is not on the list below; for any other currency there is no price, and a quote answers `unknown`.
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

export const isoDigits = (currency: string) => ISO_DIGITS[currency] ?? 2;

const intl = new Map<string, number | null>();

/** The digits this runtime's `Intl` gives a currency (it answers 2 for any code it does not know). */
export function contractDigits(currency: string): number | null {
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
export const priceable = (currency: string) =>
  /^[A-Z]{3}$/.test(currency) && KNOWN.has(currency) && (!currency.startsWith("X") || X_MONEY.has(currency)) && !UNSTABLE.has(currency) && contractDigits(currency) === isoDigits(currency);

/**
 * A Lodgify decimal amount in stay/1's minor units, or null when it is not a finite number, its currency is not
 * priceable, or it has more decimals than the currency has (a total is never rounded: it is quoted as exact).
 */
export function toContractMinor(amount: unknown, currency: string): number | null {
  if (typeof amount !== "number" || !Number.isFinite(amount) || !priceable(currency)) return null;
  const scaled = amount * 10 ** isoDigits(currency);
  const minor = Math.round(scaled);
  // A double carries about 15 digits: allow its rounding noise, refuse a real fraction of a minor unit.
  return Math.abs(minor) <= 1e12 && Math.abs(scaled - minor) <= 1e-4 ? minor : null;
}
