/** What this adapter reads from its environment beyond what every adapter reads (../kit/src/config.ts; README: Deploy). */
import { loadKitConfig, serviceUrl, type Env, type KitConfig } from "../../kit/src/index.ts";

export type Config = KitConfig & {
  /** Lodgify's Public API, without a version: https://api.lodgify.com. */
  lodgifyApi: string;
};

export function loadConfig(env: Env = process.env): Config {
  const kit = loadKitConfig(env, { id: "lodgify", tokenPrefix: "ldg" });
  // The API key of every business is sent there: never over plain http to another machine.
  return { ...kit, lodgifyApi: serviceUrl(env.LODGIFY_API_BASE?.trim() || "https://api.lodgify.com", "LODGIFY_API_BASE", kit.local) };
}
