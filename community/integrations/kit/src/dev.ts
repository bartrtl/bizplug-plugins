/**
 * Development mode (`npm run dev`, or `--dev`): everything a try-out on your own machine needs, with nothing to set.
 *
 * No BizPlug account, no database, no keys to make. The adapter answers on http://127.0.0.1:<port>; its signing key,
 * its secret key and a development key that stands in for BizPlug's are made on the first run and kept in
 * `.dev/keys.json` (so a connection made yesterday still opens today). With that last key you sign requests as
 * BizPlug would, and the adapter checks them exactly as it checks BizPlug's: `node ../kit/bin/play.ts`.
 *
 * Refused anywhere but localhost, and when NODE_ENV is production.
 */
import { generateKeyPairSync, randomBytes } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { isLocalHost, type Env } from "./config.ts";
import { loadPrivateKey, publicJwk } from "./jws.ts";

export const DEV_DIR = ".dev";
export const DEV_KEYS_FILE = "keys.json";

export type DevKeys = {
  note: string;
  /** The adapter's signing key, a private JWK as JSON text. */
  ADAPTER_SIGNING_KEY: string;
  CONNECTION_SECRET_KEY: string;
  /** The key that stands in for BizPlug's on this machine, a private JWK as JSON text. */
  BIZPLUG_DEV_SIGNING_KEY: string;
};

const privateJwk = () => JSON.stringify(generateKeyPairSync("ed25519").privateKey.export({ format: "jwk" }));

/** The development keys in `dir/.dev/keys.json`, made when the file is not there yet. */
export function devKeys(dir = process.cwd()): DevKeys {
  const file = join(dir, DEV_DIR, DEV_KEYS_FILE);
  if (existsSync(file)) {
    const keys = JSON.parse(readFileSync(file, "utf8")) as DevKeys;
    if (keys.ADAPTER_SIGNING_KEY && keys.CONNECTION_SECRET_KEY && keys.BIZPLUG_DEV_SIGNING_KEY) return keys;
  }
  const keys: DevKeys = {
    note: "Development keys, made by the adapter kit for this machine only. Never use them on a server, never commit them.",
    ADAPTER_SIGNING_KEY: privateJwk(),
    CONNECTION_SECRET_KEY: randomBytes(32).toString("base64"),
    BIZPLUG_DEV_SIGNING_KEY: privateJwk(),
  };
  mkdirSync(join(dir, DEV_DIR), { recursive: true });
  writeFileSync(join(dir, DEV_DIR, ".gitignore"), "*\n");
  writeFileSync(file, `${JSON.stringify(keys, null, 2)}\n`, { mode: 0o600 });
  return keys;
}

/** `env` with every variable a local try-out needs filled in. What the developer set stays as set. */
export function devEnv(env: Env, port: number, dir = process.cwd()): Env {
  if (env.NODE_ENV === "production") throw new Error("Development mode is refused when NODE_ENV is production.");
  const base = env.ADAPTER_BASE_URL?.trim() || `http://127.0.0.1:${port}`;
  let host = "";
  try {
    host = new URL(base).hostname;
  } catch {
    host = "";
  }
  if (!isLocalHost(host)) throw new Error("Development mode is for localhost only: ADAPTER_BASE_URL names another host.");
  const keys = devKeys(dir);
  const bizplug = publicJwk(loadPrivateKey(keys.BIZPLUG_DEV_SIGNING_KEY, "BIZPLUG_DEV_SIGNING_KEY"), "bizplug-dev");
  // The developer's own BizPlug key set, if they gave one, is used instead of the development key.
  const ownKeys = Boolean(env.BIZPLUG_KEYS_JSON?.trim() || env.BIZPLUG_KEYS_URL?.trim());
  return {
    ...env,
    ADAPTER_BASE_URL: base,
    ADAPTER_SIGNING_KEY: env.ADAPTER_SIGNING_KEY?.trim() || keys.ADAPTER_SIGNING_KEY,
    CONNECTION_SECRET_KEY: env.CONNECTION_SECRET_KEY?.trim() || keys.CONNECTION_SECRET_KEY,
    ...(ownKeys ? {} : { BIZPLUG_KEYS_JSON: JSON.stringify({ keys: [bizplug] }) }),
    // `bizplug integration test` sends `BizPlug-Signature: test`: accepted here, on localhost, and nowhere else.
    ADAPTER_TEST_MODE: env.ADAPTER_TEST_MODE?.trim() || "on",
  };
}
