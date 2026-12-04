// A new adapter in one command: a copy of the kit's starter (starter/), named for your booking system. What you get
// is a complete stay/1 adapter that already passes its tests and the demo against a stand-in; you then replace the
// stand-in's API with your booking system's (GUIDE.md).
//
//   node kit/bin/new.ts <id> [--name "<Booking system>"] [--prefix <letters>] [--author "<you>"] [--dir <folder>]
//
//   <id>        the listing's id and the folder's name: 3 to 40 lower-case letters, digits and single hyphens
//   --name      the booking system's name as people write it (default: from the id)
//   --prefix    what this adapter's connection tokens start with, 2 to 8 letters and digits (default: from the id)
//   --author    who holds the copyright, for the MIT licence file
//   --dir       where to make it (default: next to the kit, in a folder named <id>)
//
// Nothing is installed and nothing is fetched: this copies files and changes names in them.
import { existsSync, mkdirSync, readFileSync, readdirSync, statSync, writeFileSync } from "node:fs";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";

const kitDir = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const starter = join(kitDir, "starter");

function stop(message: string): never {
  console.error(`${message}\n\nUsage: node ${relative(process.cwd(), join(kitDir, "bin", "new.ts")) || "new.ts"} <id> [--name "<Booking system>"] [--prefix <letters>] [--author "<you>"] [--dir <folder>]`);
  process.exit(1);
}

const argv = process.argv.slice(2);
const flags: Record<string, string> = {};
const rest: string[] = [];
for (let i = 0; i < argv.length; i++) {
  if (!argv[i].startsWith("--")) rest.push(argv[i]);
  else if (!["name", "prefix", "author", "dir"].includes(argv[i].slice(2))) stop(`Not understood: ${argv[i]}`);
  else if (argv[i + 1] === undefined) stop(`${argv[i]} needs a value.`);
  else flags[argv[i].slice(2)] = argv[++i];
}
if (rest.length !== 1) stop(rest.length ? `One id, please: ${rest.join(" ")}` : "Which booking system? Give its id, such as hostaway.");

const id = rest[0];
if (!/^[a-z0-9]+(-[a-z0-9]+)*$/.test(id) || id.length < 3 || id.length > 40) stop(`"${id}" cannot be an id: 3 to 40 lower-case letters, digits and single hyphens.`);
if (["starter", "kit", "example", "integrations"].includes(id)) stop(`"${id}" is taken by the kit itself.`);

const words = id.split("-").map((w) => w[0].toUpperCase() + w.slice(1)).join(" ");
const name = (flags.name ?? words).trim();
// The name goes into source text, a listing and a README as it is: letters, digits and a few signs only.
if (!/^[\p{L}\p{N}][\p{L}\p{N} .&+-]{1,29}$/u.test(name)) stop(`"${name}" cannot be the name: 2 to 30 letters, digits, spaces and . & + -`);
const prefix = flags.prefix ?? (id.replace(/[^a-z]/g, "").slice(0, 3) || "adp").padEnd(2, "x");
if (!/^[a-z][a-z0-9]{1,7}$/.test(prefix)) stop(`"${prefix}" cannot be the prefix: 2 to 8 lower-case letters and digits, a letter first.`);
const author = (flags.author ?? `The bizplug-${id} authors`).trim();
if (!author || author.length > 100 || /[\u0000-\u001f<>]/.test(author)) stop("--author must be a name of at most 100 characters.");

const dest = resolve(flags.dir ?? join(kitDir, "..", id));
if (existsSync(dest) && (!statSync(dest).isDirectory() || readdirSync(dest).length)) stop(`${dest} already exists and is not empty.`);
if (dest === kitDir || dest.startsWith(kitDir + sep)) stop("Make the adapter outside the kit's own folder.");
// The adapter's files name the kit by a relative path, and there is none between two drives.
if (isAbsolute(relative(dest, kitDir))) stop("Make the adapter on the same drive as the kit.");

/** A relative address with forward slashes, as an import and a link write it. */
const address = (from: string, to: string) => {
  const r = relative(from, to).split(sep).join("/");
  return r.startsWith(".") ? r : `./${r}`;
};
/** From the adapter's folder to the kit, and from one folder deeper (src, test, scripts). */
const kitFromRoot = address(dest, kitDir);
const kitFromSub = address(join(dest, "src"), kitDir);
const upper = id.replace(/-/g, "_").toUpperCase();
const today = new Date().toISOString().slice(0, 10);

/** What the starter calls itself, and what this adapter is called instead. Longest first; each place is changed once. */
const NAMES: [string, string][] = [
  ['"../../src/index.ts"', `"${kitFromSub}/src/index.ts"`],
  ["node ../bin/", `node ${kitFromRoot}/bin/`],
  ["](../GUIDE.md)", `](${kitFromRoot}/GUIDE.md)`],
  ["](../README.md)", `](${kitFromRoot}/README.md)`],
  ['"added": "2026-12-04"', `"added": "${today}"`],
  ["Starter PMS", name],
  ["STARTER_", `${upper}_`],
  ['tokenPrefix: "str"', `tokenPrefix: "${prefix}"`],
  ["str_", `${prefix}_`],
  ["starter", id],
];
const pattern = new RegExp(NAMES.map(([from]) => from.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")).join("|"), "g");
const renamed = (text: string) => text.replace(pattern, (found) => NAMES.find(([from]) => from === found)![1]);

const SKIP = new Set(["node_modules", ".dev", ".vercel", "package-lock.json"]);
const made: string[] = [];
function copy(from: string, to: string) {
  mkdirSync(to, { recursive: true });
  for (const entry of readdirSync(from, { withFileTypes: true })) {
    if (SKIP.has(entry.name) || /\.db(-shm|-wal)?$/.test(entry.name)) continue;
    const target = join(to, renamed(entry.name));
    if (entry.isDirectory()) copy(join(from, entry.name), target);
    else if (entry.isFile()) {
      writeFileSync(target, renamed(readFileSync(join(from, entry.name), "utf8")));
      made.push(relative(dest, target).split(sep).join("/"));
    }
  }
}
copy(starter, dest);

writeFileSync(
  join(dest, "LICENSE"),
  `MIT License

Copyright (c) ${today.slice(0, 4)} ${author}

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.
`,
);
made.push("LICENSE");

const shown = relative(process.cwd(), dest) || ".";
console.log(`Made ${shown}: a stay/1 adapter for ${name}, ${made.length} files. It answers from a stand-in until you give it ${name}'s API.

  cd ${shown}
  npm run demo     the whole adapter on your machine, BizPlug's part played against it: no account, no install
  npm test         what it promises BizPlug, checked against the stand-in

Then make three files yours, in this order (${address(process.cwd(), join(kitDir, "GUIDE.md"))} walks through each):

  src/pms.ts         the calls to ${name}'s API
  test/helpers.ts    the stand-in that answers as ${name}'s documentation says
  src/app.ts         only where ${name} differs: how a business connects, what it can book

Connection tokens start with "${prefix}_". A setting of this adapter's own is ${upper}_API_BASE.`);
