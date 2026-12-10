/**
 * Issuer JWKS source for the BFF's id_token verification (moved here from the retired rooms OIDC
 * verifier, which was its only other user). ES256 keys only, single-flight bounded cache, one
 * forced refetch on an unknown `kid` (at most one per 30 s). A failed fetch never replaces a good
 * cache; an outage is `JwksUnavailableError`, never "no such key".
 */
export class JwksUnavailableError extends Error {}

export interface JwksDeps {
  fetch?: typeof fetch;
  /** Clock in ms. */
  now?: () => number;
}

const FORCED_REFETCH_MIN_MS = 30_000;
const JWKS_TTL_MS = 3_600_000;
const JWKS_MAX_KEYS = 20;

export interface JwksSource {
  key(kid: string): Promise<JsonWebKey | null>;
}

const find = (keys: JsonWebKey[], kid: string): JsonWebKey | null =>
  keys.find((k) => (k as { kid?: string }).kid === kid) ?? null;

/** Single-flight, bounded JWKS cache. A failed fetch never replaces a good cache. */
export function createJwksSource(issuer: string, deps: JwksDeps = {}): JwksSource {
  const doFetch = deps.fetch ?? fetch;
  const now = deps.now ?? Date.now;
  let cache: { keys: JsonWebKey[]; fetchedAt: number } | null = null;
  let inflight: Promise<JsonWebKey[]> | null = null;
  let lastForcedAt: number | null = null;

  function load(): Promise<JsonWebKey[]> {
    inflight ??= (async () => {
      await Promise.resolve(); // `finally` must run after `inflight` is assigned even if fetch throws at once
      try {
        const response = await doFetch(`${issuer}/jwks`);
        if (!response.ok) throw new JwksUnavailableError("jwks status");
        const body = (await response.json()) as { keys?: unknown };
        if (!body || !Array.isArray(body.keys)) throw new JwksUnavailableError("jwks shape");
        const keys = (body.keys as unknown[])
          .filter(
            (k): k is JsonWebKey =>
              typeof k === "object" &&
              k !== null &&
              typeof (k as { kid?: unknown }).kid === "string" &&
              (k as { kty?: unknown }).kty === "EC",
          )
          .slice(0, JWKS_MAX_KEYS);
        if (keys.length === 0) throw new JwksUnavailableError("jwks empty");
        cache = { keys, fetchedAt: now() };
        return keys;
      } catch (error) {
        throw error instanceof JwksUnavailableError ? error : new JwksUnavailableError("jwks");
      } finally {
        inflight = null;
      }
    })();
    return inflight;
  }

  return {
    async key(kid) {
      const fresh = cache !== null && now() - cache.fetchedAt < JWKS_TTL_MS;
      const keys = fresh && cache ? cache.keys : await load();
      const hit = find(keys, kid);
      if (hit) return hit;
      // Keys were fetched just now: a forced refetch cannot help.
      if (!fresh) return null;
      // Rotation: one forced refetch, joining an in-flight one, at most one per 30 s so a
      // garbage `kid` cannot make this Worker hammer the issuer.
      if (!inflight) {
        if (lastForcedAt !== null && now() - lastForcedAt < FORCED_REFETCH_MIN_MS) return null;
        lastForcedAt = now();
      }
      return find(await load(), kid);
    },
  };
}
