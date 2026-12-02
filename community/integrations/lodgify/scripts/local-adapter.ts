// The adapter on 127.0.0.1 with the tests' stand-in Lodgify, checked by BizPlug's conformance CLI. No call to Lodgify.
//   node scripts/local-adapter.ts                      runs `npx @bizplug/cli integration test` against it
//   BOOKING_URL='https://casa.example/book' BOOK=1 ... also offers partner_link, and makes a booking request
//   BIZPLUG_CLI='pnpm exec tsx packages/cli/src/index.ts' BIZPLUG_CLI_CWD=<biz-plug checkout> ... uses a local CLI
import { spawn } from "node:child_process";
import { generateKeyPairSync, randomBytes } from "node:crypto";
import { createServer } from "node:http";
import { createApp } from "../src/app.ts";
import { loadConfig } from "../src/config.ts";
import { listener } from "../src/server.ts";
import { MemoryStore } from "../src/store.ts";
import { fakeLodgify, KEY } from "../test/helpers.ts";

const port = Number(process.env.PORT || 8793);
const key = generateKeyPairSync("ed25519").privateKey.export({ format: "pem", type: "pkcs8" }).toString();
const cfg = loadConfig({ ADAPTER_BASE_URL: `http://127.0.0.1:${port}`, ADAPTER_SIGNING_KEY: key, CONNECTION_SECRET_KEY: randomBytes(32).toString("base64"), ADAPTER_TEST_MODE: "on" });
const handle = createApp({ cfg, store: new MemoryStore(), fetch: fakeLodgify().fetch as never });
const fields = { api_key: KEY, ...(process.env.BOOKING_URL ? { booking_url: process.env.BOOKING_URL } : {}) };
const r = await handle(new Request("http://localhost/v1/connect", { method: "POST", headers: { "bizplug-signature": "test" }, body: JSON.stringify({ fields }) }));
const token = (await r.json()).connection_token as string;
const server = createServer(listener(handle)).listen(port, "127.0.0.1", () => {
  const [cmd, ...pre] = (process.env.BIZPLUG_CLI || "npx @bizplug/cli").split(" ");
  const args = [...pre, "integration", "test", `http://127.0.0.1:${port}`, "--insecure-local", "--token", token, ...(process.env.BOOK ? ["--book"] : [])];
  const child = spawn(cmd, args, { cwd: process.env.BIZPLUG_CLI_CWD || process.cwd(), env: { ...process.env, NO_COLOR: "1" }, stdio: "inherit" });
  child.on("close", (code) => {
    server.close();
    process.exit(code ?? 1);
  });
});
