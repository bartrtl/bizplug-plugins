/**
 * `node bin/new.ts <id>` must hand a developer an adapter that works at once: its own tests pass, its demo answers
 * everything BizPlug needs, and nothing in it still carries the starter's name. Each check here runs what the
 * developer would run, in a folder made for the test and removed after it.
 */
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";

const NEW = fileURLToPath(new URL("../bin/new.ts", import.meta.url));
const room = mkdtempSync(join(tmpdir(), "bizplug-new-"));
after(() => rmSync(room, { recursive: true, force: true }));

/** A child process outside this test run: a `node --test` started from inside one would otherwise only report to it. */
const env = (() => {
  const e = { ...process.env };
  delete e.NODE_TEST_CONTEXT;
  delete e.PORT;
  return e;
})();
const run = (args: string[], cwd = room) => spawnSync(process.execPath, args, { cwd, env, encoding: "utf8", timeout: 120_000 });
const files = (dir: string): string[] => readdirSync(dir).flatMap((name) => (statSync(join(dir, name)).isDirectory() ? (name === ".dev" ? [] : files(join(dir, name))) : [join(dir, name)]));

test("new: one command makes an adapter that passes its own tests and its demo", () => {
  const dir = join(room, "sun-stays");
  const made = run([NEW, "sun-stays", "--name", "Sun & Stays", "--author", "Example Ltd", "--dir", dir]);
  assert.equal(made.status, 0, made.stderr);
  assert.match(made.stdout, /a stay\/1 adapter for Sun & Stays, 13 files/);
  assert.match(made.stdout, /Connection tokens start with "sun_"\. A setting of this adapter's own is SUN_STAYS_API_BASE\./);
  assert.deepEqual(
    files(dir).map((f) => f.slice(dir.length + 1).split("\\").join("/")).sort(),
    [".gitignore", "LICENSE", "README.md", "listing/sun-stays.json", "package.json", "scripts/demo.ts", "src/app.ts", "src/config.ts", "src/pms.ts", "src/server.ts", "test/adapter.test.ts", "test/helpers.ts", "tsconfig.json"],
  );
  // Its own name everywhere, the starter's nowhere.
  for (const f of files(dir)) assert.doesNotMatch(readFileSync(f, "utf8"), /starter|Starter PMS|STARTER_|\bstr_/, f);
  const listing = JSON.parse(readFileSync(join(dir, "listing", "sun-stays.json"), "utf8"));
  assert.deepEqual([listing.id, listing.name, listing.systems, listing.contract], ["sun-stays", "Sun & Stays (open-source adapter)", ["Sun & Stays"], "stay/1"]);
  assert.equal(listing.added, new Date().toISOString().slice(0, 10));
  assert.match(readFileSync(join(dir, "LICENSE"), "utf8"), /^MIT License\n\nCopyright \(c\) \d{4} Example Ltd\n/);
  assert.match(readFileSync(join(dir, "src", "config.ts"), "utf8"), /id: "sun-stays", tokenPrefix: "sun"/);

  const tests = run(["--test", ...readdirSync(join(dir, "test")).filter((f) => f.endsWith(".test.ts")).map((f) => join("test", f))], dir);
  assert.equal(tests.status, 0, tests.stdout.slice(-3000));
  assert.match(tests.stdout, /# pass 19\n# fail 0/);

  const demo = run(["scripts/demo.ts"], dir);
  assert.equal(demo.status, 0, demo.stdout + demo.stderr);
  assert.match(demo.stdout, /connect: "Sun & Stays: Casa Azul \(2 rooms\)"/);
  assert.match(demo.stdout, /Everything BizPlug needs answered\./);
  assert.doesNotMatch(demo.stdout, /FAIL/);
  assert.equal((demo.stdout.match(/^ {2}ok /gm) ?? []).length, 12);
});

test("new: an id, a name or a folder that cannot be used is refused, and nothing is made", () => {
  const refused = (args: string[], says: RegExp) => {
    const r = run([NEW, ...args]);
    assert.equal(r.status, 1, args.join(" "));
    assert.match(r.stderr, says, args.join(" "));
  };
  refused([], /Which booking system\?/);
  for (const id of ["ab", "My-Pms", "my_pms", "my--pms", "-pms", "pms-", "a".repeat(41), "my pms"]) refused([id, "--dir", join(room, "x")], /cannot be an id/);
  for (const id of ["starter", "kit"]) refused([id, "--dir", join(room, "x")], /taken by the kit itself/);
  refused(["acme", "--name", 'Acme "PMS"', "--dir", join(room, "x")], /cannot be the name/);
  refused(["acme", "--name", "<b>Acme</b>", "--dir", join(room, "x")], /cannot be the name/);
  refused(["acme", "--prefix", "A1", "--dir", join(room, "x")], /cannot be the prefix/);
  refused(["acme", "--colour", "blue"], /Not understood: --colour/);
  refused(["acme", "--name"], /--name needs a value/);
  refused(["acme", "--dir", fileURLToPath(new URL("../src/inside", import.meta.url))], /outside the kit's own folder/);
  assert.ok(!existsSync(join(room, "x")));

  // A folder with something in it is never written into.
  const taken = join(room, "taken");
  assert.equal(run([NEW, "taken", "--dir", taken]).status, 0);
  writeFileSync(join(taken, "notes.txt"), "mine");
  refused(["taken", "--dir", taken], /already exists and is not empty/);
  assert.equal(readFileSync(join(taken, "notes.txt"), "utf8"), "mine");
});

test("new: the longest id and name still give a draft listing that BizPlug's listing check takes", async () => {
  const id = `pms-${"x".repeat(36)}`;
  const name = "Booking Suite & Co. 1234567890";
  assert.deepEqual([id.length, name.length], [40, 30]);
  const dir = join(room, "longest");
  const made = run([NEW, id, "--name", name, "--dir", dir]);
  assert.equal(made.status, 0, made.stderr);
  const listing = JSON.parse(readFileSync(join(dir, "listing", `${id}.json`), "utf8"));
  assert.ok(listing.name.length <= 60, `name: ${listing.name.length}`);
  assert.ok(listing.summary.length <= 160, `summary: ${listing.summary.length}`);
  for (const f of listing.connect.fields) assert.ok(f.label.length <= 60 && f.help.length <= 200, f.key);
  // In BizPlug's repository the check of a listing file is four folders up: the draft passes it as it was made.
  const check = fileURLToPath(new URL("../../../../integrations/integration-listing-check.ts", import.meta.url));
  if (existsSync(check)) {
    const { INTEGRATION_CONTRACTS, integrationListingProblems } = await import(pathToFileURL(check).href);
    assert.deepEqual(integrationListingProblems(listing, { repo: "open", contracts: INTEGRATION_CONTRACTS, takenIds: [] }, `${id}.json`), []);
  }
});
