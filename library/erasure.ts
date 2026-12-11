/**
 * Erasure records (`erased_subjects.sub`): a minimal NON-REVERSIBLE keyed identifier, never the raw
 * account id. `v1:<hex>` = HMAC-SHA256(pepper key v1, "meowquiz-erased\0" + sub). A lookup recomputes it,
 * so the table alone (a leaked or restored database) does not list who was deleted.
 *
 * `ERASURE_PEPPER` = `v1:<base64url 32 bytes>[,v2:...]`, newest first (like `BFF_TOKEN_KEY`). A record is
 * written under the newest key; a lookup checks every configured key (rotation keeps old rows effective).
 * Retention: kept for as long as an older recoverable database could resurrect the account (until the
 * documented recovery horizon, docs/LIBRARY-DEPLOY.md), and never pruned sooner.
 */
export interface Erasure {
  /** JSON array of every id this sub may be recorded under (bind to `json_each(?)`). */
  lookup(sub: string): Promise<string>;
  /** The id a new record is written under. */
  record(sub: string): Promise<string>;
}

/** Test and explicit local-dev only: the raw sub as the id. Production never builds this (see `erasureFor`). */
export const rawErasure: Erasure = {
  lookup: async (sub) => JSON.stringify([sub]),
  record: async (sub) => sub,
};

const text = new TextEncoder();
const b64 = (s: string): Uint8Array<ArrayBuffer> => {
  const padded = s.replaceAll("-", "+").replaceAll("_", "/");
  return Uint8Array.from(atob(padded + "=".repeat((4 - (padded.length % 4)) % 4)), (c) =>
    c.charCodeAt(0),
  );
};

const cache = new Map<string, Erasure | null>();

/** `null` when the spec is missing or malformed (the caller fails closed). Validated now, keys imported lazily. */
export function hmacErasure(spec: string | undefined): Erasure | null {
  if (!spec) return null;
  const hit = cache.get(spec);
  if (hit !== undefined) return hit;
  const parts: { kid: string; raw: Uint8Array<ArrayBuffer> }[] = [];
  for (const part of spec.split(",")) {
    const [kid, material] = part.trim().split(":");
    if (!kid || !/^v\d{1,3}$/.test(kid) || !material || parts.some((x) => x.kid === kid))
      return remember(spec, null); // a duplicate kid would make lookups ambiguous
    try {
      const raw = b64(material);
      if (raw.byteLength < 32) return remember(spec, null);
      parts.push({ kid, raw });
    } catch {
      return remember(spec, null);
    }
  }
  const newest = parts[0];
  if (!newest) return remember(spec, null);
  const keys = Promise.all(
    parts.map(async ({ kid, raw }) => ({
      kid,
      key: await crypto.subtle.importKey("raw", raw, { name: "HMAC", hash: "SHA-256" }, false, [
        "sign",
      ]),
    })),
  );
  const id = async (kid: string, sub: string): Promise<string> => {
    const key = (await keys).find((k) => k.kid === kid)?.key;
    if (!key) throw new Error("erasure key missing");
    const mac = await crypto.subtle.sign("HMAC", key, text.encode(`meowquiz-erased\0${sub}`));
    return `${kid}:${[...new Uint8Array(mac)].map((x) => x.toString(16).padStart(2, "0")).join("")}`;
  };
  return remember(spec, {
    lookup: async (sub) => JSON.stringify(await Promise.all(parts.map((p) => id(p.kid, sub)))),
    record: (sub) => id(newest.kid, sub),
  });
}

function remember(spec: string, value: Erasure | null): Erasure | null {
  cache.set(spec, value);
  return value;
}
