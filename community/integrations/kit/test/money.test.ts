import assert from "node:assert/strict";
import { test } from "node:test";
import { asMinor, fromMinor, minorDigits, priceable, toMinor } from "../src/index.ts";

test("money: a decimal amount becomes minor units by the currency's own digits, and is never rounded", () => {
  assert.equal(toMinor(293.05, "EUR"), 29305);
  assert.equal(toMinor(0.1 + 0.2, "EUR"), 30, "a double's rounding noise is not a fraction of a cent");
  assert.equal(toMinor(1234567.89, "USD"), 123456789);
  assert.equal(toMinor(15000, "JPY"), 15000);
  assert.equal(toMinor(12.345, "KWD"), 12345);
  assert.equal(toMinor(0, "EUR"), 0);
  assert.equal(toMinor(-20, "EUR"), -2000, "a discount");
  assert.ok(Object.is(toMinor(-0, "EUR"), 0), "never a negative zero");
  for (const [amount, currency] of [[293.055, "EUR"], [15000.5, "JPY"], [Number.NaN, "EUR"], [Number.POSITIVE_INFINITY, "EUR"], [1e15, "EUR"], [null, "EUR"], [undefined, "EUR"], [{}, "EUR"], [true, "EUR"]] as const)
    assert.equal(toMinor(amount, currency), null, `${String(amount)} ${currency}`);
});

test("money: an amount written as text is read digit by digit", () => {
  assert.equal(toMinor("293.05", "EUR"), 29305);
  assert.equal(toMinor("293", "EUR"), 29300);
  assert.equal(toMinor("293.5", "EUR"), 29350);
  assert.equal(toMinor(" 293.0500 ", "EUR"), 29305, "zeros beyond the currency's digits are not a fraction");
  assert.equal(toMinor("0.07", "USD"), 7);
  assert.equal(toMinor("15000", "JPY"), 15000);
  assert.equal(toMinor("15000.00", "JPY"), 15000);
  assert.equal(toMinor("12.345", "KWD"), 12345);
  assert.equal(toMinor("-20.00", "EUR"), -2000);
  assert.equal(toMinor("9999999999.99", "EUR"), 999999999999);
  for (const text of ["293.055", "15000.5 ", "", " ", "abc", "1,234.50", "1.234,50", "12e3", "0x10", ".5", "5.", "+5", "--5", "10000000000000", "99999999999.99"])
    assert.equal(toMinor(text, text.startsWith("15000") ? "JPY" : "EUR"), null, JSON.stringify(text));
});

test("money: an amount already in minor units passes as it stands, when it is a whole number", () => {
  assert.equal(asMinor(29305, "EUR"), 29305);
  assert.equal(asMinor(50000, "JPY"), 50000);
  assert.equal(asMinor(-2000, "EUR"), -2000);
  assert.equal(asMinor(0, "EUR"), 0);
  for (const amount of [293.05, "29305", Number.NaN, 1e15, null, undefined]) assert.equal(asMinor(amount, "EUR"), null, String(amount));
});

test("money: no amount is passed on in a currency BizPlug might read with other digits", () => {
  for (const c of ["EUR", "USD", "GBP", "JPY", "KWD", "CHF", "XOF", "XCD"]) assert.equal(priceable(c), true, c);
  // Digits that differ between JavaScript runtimes, units of account, codes that are not money, and anything that is not a code.
  for (const c of ["HUF", "COP", "IDR", "PKR", "RSD", "CLF", "UYI", "UYW", "XAU", "XTS", "XXX", "ZZZ", "BTC", "eur", "EURO", "", null, undefined, 978]) {
    assert.equal(priceable(c), false, String(c));
    assert.equal(toMinor(100, c), null, String(c));
    assert.equal(toMinor("100.00", c), null, String(c));
    assert.equal(asMinor(100, c), null, String(c));
  }
});

test("money: minor units back as the decimal a booking system takes", () => {
  assert.equal(fromMinor(43912, "USD"), 439.12);
  assert.equal(fromMinor(15000, "JPY"), 15000);
  assert.equal(fromMinor(12345, "KWD"), 12.345);
  assert.deepEqual(["EUR", "JPY", "KWD", "CLP", "BHD"].map(minorDigits), [2, 0, 3, 0, 3]);
});
