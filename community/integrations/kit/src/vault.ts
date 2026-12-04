/**
 * The adapter's secret key, and everything made with it.
 *
 * One master key comes from the environment (CONNECTION_SECRET_KEY, 32 bytes). No data is ever sealed with it
 * directly: a key of its own is derived for each use and each adapter (HKDF-SHA256 over the adapter's id and the
 * purpose), so a connection token never opens as a booking link, and two adapters served by one process cannot open
 * each other's tokens even though they share the master key.
 *
 * Changing the key: put the new one in CONNECTION_SECRET_KEY and the old one in CONNECTION_SECRET_KEY_PREVIOUS. The
 * first key seals; every key in the ring still opens what it sealed. Dropping a key ends every connection made with it.
 *
 * Sealed bytes (AES-256-GCM, random 96-bit nonce, the caller's context as associated data):
 *   byte 0       1: as is; 2: deflated first (connection tokens only)
 *   bytes 1-4    which master key
 *   bytes 5-16   nonce
 *   then         the ciphertext and the 16-byte tag
 *
 * Only a connection is deflated, to fit the contract's 2,048 characters. Everything in a connection comes from one
 * party in one call, the business that connects. Anything else may hold a secret next to text that someone else
 * chooses (a stay's dates in a link, a booking system's answer in the store), and how well the two pack together
 * would then say something about the secret through the sealed text's length. So nothing else is ever packed.
 */
import { createCipheriv, createDecipheriv, createHmac, hkdfSync, randomBytes, timingSafeEqual } from "node:crypto";
import { deflateRawSync, inflateRawSync } from "node:zlib";
import { b64u, fromB64u } from "./b64.ts";

/** What a derived key is for. Each purpose has its own key. */
export type Purpose = "connection" | "offer" | "link" | "ref" | "store" | "name";

const SALT = Buffer.from("bizplug-adapter-kit/1");
const HEAD = 5;
const NONCE = 12;
const TAG = 16;
/** Nothing this kit seals is larger; an opened text over this is refused rather than inflated. */
const MAX_PLAIN = 64 * 1024;
/** The one purpose whose text is deflated before it is sealed (see above). */
const PACKED: Purpose = "connection";
export const MAC_BYTES = 16;

type MasterKey = { id: Buffer; derive: (purpose: string) => Buffer };

export class Vault {
  private readonly keys: MasterKey[];

  /** `masters[0]` seals; all of them open. `scope` is the adapter's id: other scopes derive other keys. */
  constructor(masters: Buffer[], scope: string) {
    if (!masters.length) throw new Error("A vault needs a key.");
    this.keys = masters.map((master) => {
      if (master.length !== 32) throw new Error("A vault key must be 32 bytes.");
      const made = new Map<string, Buffer>();
      const derive = (purpose: string) => {
        let k = made.get(purpose);
        if (!k) made.set(purpose, (k = Buffer.from(hkdfSync("sha256", master, SALT, `${scope}\n${purpose}`, 32))));
        return k;
      };
      return { id: Buffer.from(derive("key id").subarray(0, 4)), derive };
    });
  }

  seal(purpose: Purpose, plain: string | Buffer, context = ""): Buffer {
    const key = this.keys[0];
    let data = typeof plain === "string" ? Buffer.from(plain, "utf8") : plain;
    let form = 1;
    if (purpose === PACKED && data.length > 96) {
      const packed = deflateRawSync(data, { level: 9 });
      if (packed.length < data.length) {
        data = packed;
        form = 2;
      }
    }
    const head = Buffer.concat([Buffer.from([form]), key.id]);
    const nonce = randomBytes(NONCE);
    const c = createCipheriv("aes-256-gcm", key.derive(purpose), nonce, { authTagLength: TAG });
    c.setAAD(Buffer.concat([head, Buffer.from(context, "utf8")]));
    const sealed = Buffer.concat([c.update(data), c.final()]);
    return Buffer.concat([head, nonce, sealed, c.getAuthTag()]);
  }

  /** The plain bytes, or null when this vault did not seal them for this purpose and context. */
  open(purpose: Purpose, sealed: Buffer, context = ""): Buffer | null {
    if (sealed.length < HEAD + NONCE + TAG || (sealed[0] !== 1 && !(sealed[0] === 2 && purpose === PACKED))) return null;
    const head = sealed.subarray(0, HEAD);
    const key = this.keys.find((k) => k.id.equals(head.subarray(1)));
    if (!key) return null;
    try {
      const d = createDecipheriv("aes-256-gcm", key.derive(purpose), sealed.subarray(HEAD, HEAD + NONCE), { authTagLength: TAG });
      d.setAAD(Buffer.concat([head, Buffer.from(context, "utf8")]));
      d.setAuthTag(sealed.subarray(sealed.length - TAG));
      const data = Buffer.concat([d.update(sealed.subarray(HEAD + NONCE, sealed.length - TAG)), d.final()]);
      return sealed[0] === 2 ? inflateRawSync(data, { maxOutputLength: MAX_PLAIN }) : data;
    } catch {
      return null;
    }
  }

  /** Sealed, as text that fits a URL, a header and a JSON string. */
  sealText(purpose: Purpose, plain: string, context = ""): string {
    return b64u(this.seal(purpose, plain, context));
  }

  openText(purpose: Purpose, sealed: string, context = ""): string | null {
    if (!/^[A-Za-z0-9_-]+$/.test(sealed)) return null;
    const bytes = fromB64u(sealed);
    // One spelling only: a decoder that drops a stray last character must not make two texts of one seal.
    if (b64u(bytes) !== sealed) return null;
    return this.open(purpose, bytes, context)?.toString("utf8") ?? null;
  }

  /** A 16-byte tag only this vault can make for `data` (HMAC-SHA256, cut to 128 bits). */
  mac(purpose: Purpose, data: string): Buffer {
    return createHmac("sha256", this.keys[0].derive(purpose)).update(data).digest().subarray(0, MAC_BYTES);
  }

  /** True when one of this vault's keys made `tag` for `data`. */
  macOk(purpose: Purpose, data: string, tag: Buffer): boolean {
    if (tag.length !== MAC_BYTES) return false;
    let ok = false;
    // Every key is tried, whatever the result so far: how long this takes says nothing about which one matched.
    for (const k of this.keys) if (timingSafeEqual(createHmac("sha256", k.derive(purpose)).update(data).digest().subarray(0, MAC_BYTES), tag)) ok = true;
    return ok;
  }
}
