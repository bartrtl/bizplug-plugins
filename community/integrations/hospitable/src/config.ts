/** What this adapter reads from its environment beyond what every adapter reads (../kit/src/config.ts; README: Deploy). */
import { loadKitConfig, serviceUrl, type Env, type KitConfig } from "../../kit/src/index.ts";

/** A vendor's OAuth client at Hospitable, and where Hospitable's sign-in lives. */
export type OAuthClient = { clientId: string; clientSecret: string; authorizeUrl: string; tokenUrl: string };

export type Config = KitConfig & {
  /** Hospitable's Public API, with its version: https://public.api.hospitable.com/v2. */
  hospitableApi: string;
  /**
   * Set when this adapter is an approved Hospitable vendor: businesses then connect by signing in to Hospitable
   * (listing `connect.kind: "redirect"`). Unset, they connect with a Personal Access Token (`connect.kind: "fields"`).
   */
  oauth: OAuthClient | null;
  /** Hosts a booking link may forward a guest to: where Hospitable's booking flow lives. */
  bookingHosts: string[];
};

const HOST = /^(?=.{1,253}$)(?:(?!-)[a-z0-9-]{1,63}(?<!-)\.)+[a-z]{2,63}$/;

export function loadConfig(env: Env = process.env): Config {
  const kit = loadKitConfig(env, { id: "hospitable", tokenPrefix: "hsp" });
  const clientId = env.HOSPITABLE_CLIENT_ID?.trim();
  const clientSecret = env.HOSPITABLE_CLIENT_SECRET?.trim();
  if (!clientId !== !clientSecret) throw new Error("Set both HOSPITABLE_CLIENT_ID and HOSPITABLE_CLIENT_SECRET, or neither");
  // Every business's access token is sent to the first address, the vendor's secret to the second: never over plain
  // http to another machine.
  const hospitableApi = serviceUrl(env.HOSPITABLE_API_BASE?.trim() || "https://public.api.hospitable.com/v2", "HOSPITABLE_API_BASE", kit.local);
  const authBase = serviceUrl(env.HOSPITABLE_AUTH_BASE?.trim() || "https://auth.hospitable.com", "HOSPITABLE_AUTH_BASE", kit.local);
  const bookingHosts = (env.HOSPITABLE_BOOKING_HOSTS || "booking.hospitable.com").split(/[\s,]+/).filter(Boolean).map((h) => h.toLowerCase());
  for (const h of bookingHosts) if (!HOST.test(h)) throw new Error(`HOSPITABLE_BOOKING_HOSTS: "${h}" is not a host name`);
  return {
    ...kit,
    hospitableApi,
    oauth: clientId && clientSecret ? { clientId, clientSecret, authorizeUrl: `${authBase}/oauth/authorize`, tokenUrl: `${authBase}/oauth/token` } : null,
    bookingHosts,
  };
}
