import { rawErasure } from "./erasure";
import type { D1Like } from "./d1";
import { createKeyring, randomB64 } from "./bff/crypto";
import { createJwksSource } from "./bff/oidc";
import type { BffDeps } from "./bff/session";
import { SessionStore } from "./bff/session-store";
import { LibraryStore } from "./store-d1";
import { CLIENT_ID, CLIENT_SECRET, ISSUER, fakeAuth } from "./test-auth";
import { newTestDb } from "./test-d1";

export const APP = "https://app.test";

export async function makeBff(over: Partial<BffDeps> = {}) {
  const { db, d1 } = newTestDb();
  const clock = { now: 1_800_000_000_000 };
  const auth = await fakeAuth(clock);
  const pending: Promise<unknown>[] = [];
  const store = new SessionStore(d1 as D1Like, rawErasure);
  const keyring = await createKeyring(`k1:${randomB64(32)}`);
  if (!keyring) throw new Error("keyring");
  const oidcDeps = {
    fetch: auth.fetch,
    jwks: createJwksSource(ISSUER, { fetch: auth.fetch, now: () => clock.now }),
    nowSeconds: () => Math.floor(clock.now / 1000),
  };
  const deps: BffDeps = {
    store,
    cfg: {
      issuer: ISSUER,
      clientId: CLIENT_ID,
      clientSecret: CLIENT_SECRET,
      redirectUri: `${APP}/api/auth/callback`,
    },
    oidc: oidcDeps,
    keyring,
    appOrigin: APP,
    now: () => clock.now,
    waitUntil: (p) => void pending.push(p),
    forceRefreshBefore: 0,
    previewAllows: () => true,
    ...over,
  };
  return {
    db,
    d1,
    clock,
    auth,
    deps,
    store,
    libStore: new LibraryStore(d1, rawErasure),
    settle: () => Promise.all(pending.splice(0)),
  };
}
