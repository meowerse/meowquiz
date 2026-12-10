import { Hono } from "hono";
import { b64urlDecode, b64urlEncode, pkceChallenge, randomB64, sameString } from "./crypto";
import * as oidc from "./oidc";
import {
  COOKIE,
  createSession,
  csrfOk,
  expireCookie,
  logout,
  readCookie,
  resolveSession,
  sessionCookie,
  txCookie,
  type BffDeps,
} from "./session";

const NO_STORE = { "cache-control": "private, no-store" } as const;

/** `return` must be a same-origin relative path; anything else becomes `/` (C24). */
export function safeReturn(value: string | null): string {
  if (
    !value ||
    value.length > 512 ||
    !/^\/(?![/\\])[\x20-\x7e]*$/.test(value) ||
    value.startsWith("/api/")
  )
    return "/";
  return value;
}

export function authRoutes(deps: BffDeps): Hono {
  const app = new Hono();
  app.onError(() => Response.json({ code: "INTERNAL" }, { status: 500, headers: NO_STORE }));
  app.notFound(() => Response.json({ code: "NOT_FOUND" }, { status: 404, headers: NO_STORE }));

  app.get("/api/auth/login", async (c) => {
    const state = randomB64(24);
    const nonce = randomB64(16);
    const verifier = randomB64(32);
    const ret = safeReturn(c.req.query("return") ?? null);
    const tx = b64urlEncode(
      new TextEncoder().encode(JSON.stringify({ state, nonce, verifier, ret })),
    );
    const url = oidc.authorizeUrl(deps.cfg, {
      state,
      nonce,
      challenge: await pkceChallenge(verifier),
      fresh: c.req.query("fresh") === "1",
    });
    return new Response(null, {
      status: 302,
      headers: {
        location: url,
        "set-cookie": `${txCookie(state)}=${tx}; Secure; HttpOnly; SameSite=Lax; Path=/; Max-Age=600`,
        ...NO_STORE,
      },
    });
  });

  app.get("/api/auth/callback", async (c) => {
    // The state names a cookie: only our own alphabet may reach a cookie name or a Set-Cookie header.
    const rawState = c.req.query("state") ?? "";
    const state = /^[A-Za-z0-9_-]{16,64}$/.test(rawState) ? rawState : "";
    const code = c.req.query("code") ?? "";
    const fail = (): Response =>
      new Response(null, {
        status: 302,
        headers: [
          ["location", "/?auth=failed"],
          ...(state ? [["set-cookie", expireCookie(txCookie(state))] as [string, string]] : []),
          ["cache-control", "private, no-store"],
        ],
      });
    const raw = state !== "" ? readCookie(c.req.header("cookie") ?? null, txCookie(state)) : null;
    if (!raw || !code) return fail();
    let tx: { state: string; nonce: string; verifier: string; ret: string };
    try {
      tx = JSON.parse(new TextDecoder().decode(b64urlDecode(raw))) as typeof tx;
    } catch {
      return fail();
    }
    // RFC 9207 mix-up defence: Auth names itself on the redirect.
    if (!sameString(tx.state, state) || c.req.query("iss") !== deps.cfg.issuer) return fail();
    const tokens = await oidc.exchangeCode(deps.cfg, deps.oidc, code, tx.verifier);
    if (!tokens?.idToken || !tokens.refreshToken) return fail();
    const claims = await oidc.verifyIdToken(deps.cfg, deps.oidc, tokens.idToken, tx.nonce);
    if (!claims) return fail();
    if (!deps.previewAllows(claims.sub)) {
      // Preview gate: no session row, no cookie. The refresh token is revoked at Auth; if that
      // fails the cron retries it (`pending_revocations`).
      if (!(await oidc.revoke(deps.cfg, deps.oidc, tokens.refreshToken))) {
        await deps.store.queueRevocation(
          randomB64(16),
          await deps.keyring.encrypt(tokens.refreshToken),
          deps.now(),
        );
      }
      return new Response(null, {
        status: 302,
        headers: [
          ["location", "/?preview=denied"],
          ["set-cookie", expireCookie(txCookie(state))],
          ["cache-control", "private, no-store"],
        ],
      });
    }
    const { id, remainingMs } = await createSession(
      deps,
      claims,
      tokens.refreshToken,
      tokens.expiresIn,
    );
    const headers = new Headers({
      location: safeReturn(tx.ret),
      "cache-control": "private, no-store",
    });
    headers.append("set-cookie", sessionCookie(id, remainingMs));
    headers.append("set-cookie", expireCookie(txCookie(state)));
    return new Response(null, { status: 302, headers });
  });

  app.get("/api/auth/session", async (c) => {
    const r = await resolveSession(deps, c.req.header("cookie") ?? null);
    if (!r.ok)
      return Response.json(
        { code: r.code },
        {
          status:
            r.code === "ACCOUNT_GONE"
              ? 410
              : r.code === "RETRY_LATER"
                ? 503
                : r.code === "PREVIEW_ONLY"
                  ? 403
                  : 401,
          headers: NO_STORE,
        },
      );
    return Response.json(
      // `preview: true` = this account passes the preview gate: the UI may show its entry points.
      { sub: r.sub, authTime: r.authTime, expiresAt: r.expiresAt, preview: true },
      { headers: NO_STORE },
    );
  });

  app.post("/api/auth/logout", async (c) => {
    if (!csrfOk(c.req.raw, deps.appOrigin))
      return Response.json({ code: "FORBIDDEN" }, { status: 403, headers: NO_STORE });
    await logout(deps, c.req.header("cookie") ?? null);
    // No Clear-Site-Data: "storage" would wipe local quizzes, "cookies" spans *.alxnko.dev (Auth, Meowsenger).
    return new Response(null, {
      status: 204,
      headers: { "set-cookie": expireCookie(COOKIE), ...NO_STORE },
    });
  });

  return app;
}
