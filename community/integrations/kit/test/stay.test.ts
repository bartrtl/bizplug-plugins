import assert from "node:assert/strict";
import { test } from "node:test";
import { AdapterError, dayNumber, isoDay, isoSeconds, publicHttps, readCalendar, readGuest, readStay, UNIT_ID } from "../src/index.ts";
import { NOW } from "./helpers.ts";

const says = (part: string) => (e: unknown) => e instanceof AdapterError && e.code === "invalid_request" && e.message.includes(part);
const STAY = { unit: "villa", check_in: "2027-04-12", check_out: "2027-04-15", adults: 2, children: 1 };

test("dates: only a real calendar date is a date", () => {
  assert.equal(isoDay(dayNumber("2027-04-12")), "2027-04-12");
  assert.equal(dayNumber("2028-02-29") - dayNumber("2028-02-28"), 1, "a leap day");
  for (const v of ["2027-02-30", "2027-13-01", "2027-4-12", "12-04-2027", "2027-04-12T00:00:00Z", " 2027-04-12", "", null, undefined, 20270412, {}]) assert.ok(Number.isNaN(dayNumber(v)), String(v));
  assert.equal(isoSeconds(Date.parse("2027-03-12T09:30:00.789Z")), "2027-03-12T09:30:00Z");
});

test("a stay: read as asked, with its nights counted", () => {
  assert.deepEqual(readStay(STAY, NOW), { ...STAY, nights: 3, last_night: "2027-04-14" });
  assert.equal(readStay({ ...STAY, unit: 7 }, NOW).unit, "", "a unit that is not a text is no unit: the adapter answers 404 for it");
  assert.equal(readStay({ ...STAY, check_in: "2027-02-28", check_out: "2027-03-01" }, NOW).nights, 1);
  // Yesterday may still be today where the guest is; the day before has passed everywhere.
  assert.equal(readStay({ ...STAY, check_in: "2027-02-28", check_out: "2027-03-02" }, NOW).nights, 2);
  assert.throws(() => readStay({ ...STAY, check_in: "2027-02-27", check_out: "2027-03-02" }, NOW), says("check_in has passed"));
});

test("a stay: what is not one is refused with the field's name", () => {
  const cases: [Record<string, unknown>, string][] = [
    [{ check_in: "2027-02-30" }, "check_in must be"],
    [{ check_in: 20270412 }, "check_in must be"],
    [{ check_out: "soon" }, "check_out must be"],
    [{ check_out: "2027-04-12" }, "check_out must be after"],
    [{ check_out: "2027-04-11" }, "check_out must be after"],
    [{ check_out: "2028-04-13" }, "at most 365 nights"],
    [{ adults: 0 }, "adults"],
    [{ adults: 51 }, "adults"],
    [{ adults: 2.5 }, "adults"],
    [{ adults: "2" }, "adults"],
    [{ children: -1 }, "children"],
    [{ children: 51 }, "children"],
    [{ children: undefined }, "children"],
  ];
  for (const [over, part] of cases) assert.throws(() => readStay({ ...STAY, ...over }, NOW), says(part), JSON.stringify(over));
  assert.equal(readStay({ ...STAY, check_out: "2028-04-11" }, NOW).nights, 365);
});

test("a calendar: every day asked about, at most 62 with both ends counted", () => {
  const ask = (query: string) => readCalendar(new URL(`https://adapter.example/v1/calendar?${query}`));
  const r = ask("unit=villa&from=2027-04-29&to=2027-05-02");
  assert.deepEqual(r, { unit: "villa", from: "2027-04-29", to: "2027-05-02", dates: ["2027-04-29", "2027-04-30", "2027-05-01", "2027-05-02"] });
  assert.equal(ask("unit=villa&from=2027-04-01&to=2027-04-01").dates.length, 1);
  assert.equal(ask("unit=villa&from=2027-04-01&to=2027-06-01").dates.length, 62);
  assert.equal(ask("from=2027-04-01&to=2027-04-02").unit, "");
  assert.throws(() => ask("unit=villa&from=2027-04-01&to=2027-06-02"), says("At most 62 days"));
  assert.throws(() => ask("unit=villa&from=2027-04-02&to=2027-04-01"), says("to must not be before from"));
  assert.throws(() => ask("unit=villa&to=2027-04-01"), says("from must be"));
  assert.throws(() => ask("unit=villa&from=2027-04-01&to=2027-04-31"), says("to must be"));
});

test("a guest: one line of plain text each, no longer than the contract sends", () => {
  assert.deepEqual(readGuest({ guest: { name: "  Ana   Silva ", email: "ana@example.com", phone: "+351 912 345 678" } }), { name: "Ana Silva", email: "ana@example.com", phone: "+351 912 345 678" });
  assert.deepEqual(readGuest({ guest: { name: "Ana\r\nSilva\u0000", email: "ana@example.com" } }), { name: "Ana Silva", email: "ana@example.com" });
  const long = readGuest({ guest: { name: "n".repeat(500), email: `${"e".repeat(300)}@example.com`.slice(-200), phone: "1".repeat(100) } });
  assert.deepEqual([long.name.length, long.email.length, long.phone?.length], [120, 200, 40]);
  for (const guest of [undefined, null, "Ana", [], {}, { name: "Ana" }, { name: "", email: "ana@example.com" }, { name: "Ana", email: "ana.example.com" }, { name: "Ana", email: "ana@example" }, { name: 5, email: "ana@example.com" }])
    assert.throws(() => readGuest({ guest }), says("guest."), JSON.stringify(guest));
});

test("a web address a guest may be sent to: https, a named host, nothing hidden in it", () => {
  assert.equal(publicHttps("https://casa-azul.example/book?lang=en")?.hostname, "casa-azul.example");
  assert.equal(publicHttps(" https://casa-azul.example ")?.href, "https://casa-azul.example/");
  for (const v of ["http://casa-azul.example", "https://user:pw@casa-azul.example", "https://casa-azul.example:8443/", "https://localhost/book", "https://10.0.0.5/book", "https://[::1]/book", "javascript:alert(1)", "//casa-azul.example", "casa-azul.example", "https://casa azul.example", `https://casa-azul.example/${"a".repeat(2000)}`, "", null, 5])
    assert.equal(publicHttps(v), null, String(v).slice(0, 60));
  assert.equal(publicHttps("https://casa-azul.example/book", 20), null, "longer than the adapter allows");
});

test("a unit id is what stay/1 allows", () => {
  for (const id of ["villa", "501-901", "A.b_c-1", "x".repeat(64)]) assert.ok(UNIT_ID.test(id), id);
  for (const id of ["", "x".repeat(65), "villa azul", "villa/azul", "villa#1", "ünit"]) assert.ok(!UNIT_ID.test(id), id);
});
