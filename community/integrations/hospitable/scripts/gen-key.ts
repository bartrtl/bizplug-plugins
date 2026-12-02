// Prints a new Ed25519 signing key (ADAPTER_SIGNING_KEY) and a sealing key (CONNECTION_SECRET_KEY).
//   npm run key
import { generateKeyPairSync, randomBytes } from "node:crypto";
import { publicJwk } from "../src/jws.ts";

const { privateKey } = generateKeyPairSync("ed25519");
const pem = privateKey.export({ format: "pem", type: "pkcs8" }).toString();
console.log(`ADAPTER_SIGNING_KEY="${pem.trim().replace(/\n/g, "\\n")}"`);
console.log(`ADAPTER_KEY_ID="${publicJwk(privateKey).kid}"`);
console.log(`CONNECTION_SECRET_KEY="${randomBytes(32).toString("base64")}"`);
