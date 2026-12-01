/** Guesty gives money in major units (116.4 USD); stay/1 answers in minor units (11640). */
const digits = new Map<string, number>();

export function decimals(currency: string): number {
  let d = digits.get(currency);
  if (d === undefined) {
    try {
      d = new Intl.NumberFormat("en", { style: "currency", currency }).resolvedOptions().maximumFractionDigits ?? 2;
    } catch {
      d = 2;
    }
    digits.set(currency, d);
  }
  return d;
}

export const toMinor = (amount: number, currency: string) => Math.round(amount * 10 ** decimals(currency));
export const fromMinor = (amount: number, currency: string) => amount / 10 ** decimals(currency);
