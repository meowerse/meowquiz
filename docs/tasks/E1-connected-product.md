# E1 - Connected product (first real phone + display journey)

**Status:** review-ready (branch `feat/connected-product`); checks: `bun run check`, `bun run test`, `bun run e2e:connected`.

Spec: `meowverse-design/2026-12-08-connected-room-contracts.md` (incl. post-review addendum) and
roadmap Addendum 3. Builds on the merged rooms foundation (PR #22).

## Scope

1. `rooms/verifier.ts`: real Meowerse Auth OIDC access-token verification (issuer, audience,
   `client_id`, JWKS with unknown-kid refresh, expiry, skew). Synthetic stays dev/test only.
2. Host UI "Connect displays" (upload, pairing, device list, transfer, recover, end) and a phone
   remote screen driven by the room, not by the local engine.
3. `/viewer` pairing route: account-free, display-side confirm, auto-reconnect, stale state.
4. Rooms hardening: Origin checks, command-log prune window (M6), recovery rate limit and
   fresh-auth, untracked `.wrangler/state`, staging config, CSP for wss, privacy-safe metrics.
5. Offline standalone unchanged. ru/en strings; no translated strings in server state.

## Not done on purpose

`operator.tsx` is NOT moved onto `applyCommand` (the local game keeps its own engine; the
remote is a separate screen). No deploy, no OAuth client registration (see
`docs/CONNECTED-OAUTH.md`), no media, no Tauri host sign-in.
