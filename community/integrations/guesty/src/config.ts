/** What the Guesty adapter reads from its environment, on top of what every adapter reads (../../kit/src/config.ts). */
import { loadKitConfig, serviceUrl, type Env, type KitConfig } from "../../kit/src/index.ts";

export type Config = KitConfig & {
  /** Guesty's Open API, without the /v1. */
  guestyApi: string;
  /** Where a client id and secret are exchanged for an access token. */
  guestyTokenUrl: string;
};

export function loadConfig(env: Env = process.env): Config {
  const kit = loadKitConfig(env, { id: "guesty", tokenPrefix: "gst" });
  const guestyApi = serviceUrl(env.GUESTY_API_BASE?.trim() || "https://open-api.guesty.com", "GUESTY_API_BASE", kit.local);
  return { ...kit, guestyApi, guestyTokenUrl: serviceUrl(env.GUESTY_TOKEN_URL?.trim() || `${guestyApi}/oauth2/token`, "GUESTY_TOKEN_URL", kit.local) };
}
