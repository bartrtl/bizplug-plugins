/** What this adapter reads from its environment beyond what every adapter reads (the kit's README: Deploy). */
import { loadKitConfig, serviceUrl, type Env, type KitConfig } from "../../src/index.ts";

export type Config = KitConfig & {
  /** Starter PMS's API, without a closing slash. */
  api: string;
};

export function loadConfig(env: Env = process.env): Config {
  // The id is the listing's id and the path under a shared address; the prefix is what a connection token starts with.
  const kit = loadKitConfig(env, { id: "starter", tokenPrefix: "str" });
  // Every business's API key is sent there: never over plain http to another machine.
  return { ...kit, api: serviceUrl(env.STARTER_API_BASE?.trim() || "https://api.starter.example", "STARTER_API_BASE", kit.local) };
}
