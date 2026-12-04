// New keys for a deployment. Run it in your own terminal and put the two values in your host's secret settings:
// they are never written to a file here.
//   node bin/keys.ts
import { generateKeyPairSync, randomBytes } from "node:crypto";
import { publicJwk } from "../src/jws.ts";

const { privateKey } = generateKeyPairSync("ed25519");
console.log(`ADAPTER_SIGNING_KEY=${privateKey.export({ format: "der", type: "pkcs8" }).toString("base64")}`);
console.log(`CONNECTION_SECRET_KEY=${randomBytes(32).toString("base64")}`);
console.error(`
The first signs your quotes (its public half is served at <base_url>/.well-known/jwks.json, key id ${publicJwk(privateKey).kid}).
The second seals connection tokens: whoever has it can read the booking-system credentials inside a token, and
changing it ends every connection (kit/README.md: Changing the secret key). One pair serves every adapter you run
in one process. Keep both out of files, chats and commits.`);
