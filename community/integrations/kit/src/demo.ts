/**
 * An adapter's `npm run demo`: the adapter in development mode on this machine, a stand-in for its booking system,
 * and BizPlug played against it (bin/play.ts), every request really signed. No account anywhere, nothing to set,
 * and nothing leaves this machine.
 *
 *   npm run demo                       plays and exits (0 when everything BizPlug needs answered)
 *   npm run demo -- --keep             then keeps serving, for your own calls and `npx @bizplug/cli integration test`
 *   npm run demo -- name=value ...     more of the listing's connect fields, or other values for them
 */
import { spawn } from "node:child_process";
import { createServer } from "node:net";
import { fileURLToPath } from "node:url";
import { run, type AdapterModule } from "./server.ts";
import type { FetchLike } from "./signature.ts";

const freePort = () =>
  new Promise<number>((resolve, reject) => {
    const probe = createServer();
    probe.once("error", reject);
    probe.listen(0, "127.0.0.1", () => {
      const { port } = probe.address() as { port: number };
      probe.close(() => resolve(port));
    });
  });

export async function demo(
  adapter: AdapterModule,
  options: {
    /** What answers instead of the booking system: the adapter's own test double. */
    fetch: FetchLike;
    /** The listing's connect fields, as the stand-in accepts them. */
    fields: Record<string, string>;
    /** A booking method to try as well: the stand-in takes the booking, nothing real is made. */
    book?: string;
    argv?: string[];
  },
): Promise<void> {
  const argv = options.argv ?? process.argv.slice(2);
  const keep = argv.includes("--keep");
  const fields = { ...options.fields, ...Object.fromEntries(argv.filter((a) => /^[a-z_]+=/.test(a)).map((a) => [a.slice(0, a.indexOf("=")), a.slice(a.indexOf("=") + 1)])) };
  const port = Number(process.env.PORT) || (await freePort());
  const running = await run([adapter], { argv: ["--dev"], port, fetch: options.fetch, quiet: true });
  const base = `http://127.0.0.1:${running.port}`;
  console.log(`${adapter.id} on ${base}, with a stand-in for its booking system. Nothing here calls the real one.\n`);
  const play = fileURLToPath(new URL("../bin/play.ts", import.meta.url));
  const args = [play, base, ...Object.entries(fields).map(([k, v]) => `${k}=${v}`), ...(options.book ? ["--book", options.book] : []), ...(keep ? [] : ["--hint", "off"])];
  const code = await new Promise<number>((resolve) => spawn(process.execPath, args, { stdio: "inherit" }).on("close", (c) => resolve(c ?? 1)));
  if (keep && code === 0) {
    console.log(`\nStill serving on ${base}. Ctrl+C stops it.`);
    process.once("SIGINT", () => void running.close().finally(() => process.exit(0)));
    return;
  }
  await running.close();
  process.exit(code);
}
