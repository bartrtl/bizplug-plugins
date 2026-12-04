export const b64u = (b: Buffer | Uint8Array | string) => Buffer.from(b).toString("base64url");
export const fromB64u = (s: string) => Buffer.from(s, "base64url");
