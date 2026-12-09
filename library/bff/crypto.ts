const enc = new TextEncoder();

export function b64urlEncode(bytes: Uint8Array): string {
  let binary = "";
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary).replaceAll("+", "-").replaceAll("/", "_").replaceAll("=", "");
}

export function b64urlDecode(text: string): Uint8Array<ArrayBuffer> {
  const padded = text.replaceAll("-", "+").replaceAll("_", "/");
  return Uint8Array.from(atob(padded + "=".repeat((4 - (padded.length % 4)) % 4)), (c) =>
    c.charCodeAt(0),
  );
}

export const randomB64 = (bytes: number): string =>
  b64urlEncode(crypto.getRandomValues(new Uint8Array(bytes)));

export async function sha256Text(text: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", enc.encode(text));
  return Array.from(new Uint8Array(digest), (b) => b.toString(16).padStart(2, "0")).join("");
}

export async function pkceChallenge(verifier: string): Promise<string> {
  return b64urlEncode(new Uint8Array(await crypto.subtle.digest("SHA-256", enc.encode(verifier))));
}

export const sameString = (a: string, b: string): boolean => {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i += 1) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
};

/**
 * AES-GCM keyring for `refresh_enc`. `BFF_TOKEN_KEY` = `kid:base64url(32 bytes)[,kid:...]`: the first key
 * encrypts, every key decrypts (rotation). Ciphertext = `kid.iv.ct`; the kid is bound as AAD.
 */
export interface Keyring {
  encrypt(plain: string): Promise<string>;
  decrypt(blob: string): Promise<string | null>;
}

export async function createKeyring(spec: string): Promise<Keyring | null> {
  const keys = new Map<string, CryptoKey>();
  let first = "";
  for (const part of spec.split(",")) {
    const [kid, material] = part.trim().split(":");
    if (!kid || !material || b64urlDecode(material).byteLength !== 32) return null;
    keys.set(
      kid,
      await crypto.subtle.importKey("raw", b64urlDecode(material), "AES-GCM", false, [
        "encrypt",
        "decrypt",
      ]),
    );
    first ||= kid;
  }
  if (!first) return null;
  return {
    async encrypt(plain) {
      const iv = crypto.getRandomValues(new Uint8Array(12));
      const key = keys.get(first);
      if (!key) throw new Error("no key");
      const ct = await crypto.subtle.encrypt(
        { name: "AES-GCM", iv, additionalData: enc.encode(first) },
        key,
        enc.encode(plain),
      );
      return `${first}.${b64urlEncode(iv)}.${b64urlEncode(new Uint8Array(ct))}`;
    },
    async decrypt(blob) {
      const [kid, iv, ct] = blob.split(".");
      const key = kid ? keys.get(kid) : undefined;
      if (!kid || !iv || !ct || !key) return null;
      try {
        const plain = await crypto.subtle.decrypt(
          { name: "AES-GCM", iv: b64urlDecode(iv), additionalData: enc.encode(kid) },
          key,
          b64urlDecode(ct),
        );
        return new TextDecoder().decode(plain);
      } catch {
        return null;
      }
    },
  };
}
