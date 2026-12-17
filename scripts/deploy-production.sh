#!/usr/bin/env bash
# One-command PRODUCTION deploy of MeowQuiz on https://quiz.alxnko.dev: three Workers, one origin.
#   library (/api/auth/*, /api/library/*)  ->  rooms (/api/rooms*, /api/join*, /api/pairings*)  ->  frontend
# The order matters: rooms binds `SESSION` to meowquiz-library, and a binding to a Worker that does not
# exist fails the rooms deploy. Each stage is smoke-tested before the next one deploys.
# Run from a clean checkout of origin/main (enforced). CLOUDFLARE_API_TOKEN and CLOUDFLARE_ACCOUNT_ID
# come from the environment, never from this repo. See docs/LIBRARY-DEPLOY.md (owner steps, rollback).
# Sign-in entry is visible by default (VITE_MQ_OPEN=1); server access still follows PREVIEW_MODE.
set -euo pipefail
cd "$(dirname "$0")/.."
ORIGIN="https://quiz.alxnko.dev"
WR="bunx wrangler@4.172.1"
LOG="$(mktemp)"
trap 'rm -f "$LOG"' EXIT

fail() { echo "ERROR: $*" >&2; exit 1; }

# ---- 0. preflight (nothing is deployed before every check passes) --------------------------------
git fetch -q origin
[ "$(git rev-parse HEAD)" = "$(git rev-parse origin/main)" ] || fail "HEAD is not origin/main"
[ -z "$(git status --porcelain)" ] || fail "working tree not clean"
[ -n "${CLOUDFLARE_API_TOKEN:-}" ] && [ -n "${CLOUDFLARE_ACCOUNT_ID:-}" ] || fail "CLOUDFLARE_API_TOKEN / CLOUDFLARE_ACCOUNT_ID not set"
! grep -q "REPLACE_WITH" library/wrangler.jsonc || fail "library/wrangler.jsonc still has the D1 database_id placeholder (docs/LIBRARY-DEPLOY.md section 1)"
# The production UI and library must agree about media support.
grep -qE '^[[:space:]]*"TEXT_ONLY":[[:space:]]*"1"' library/wrangler.jsonc || fail "expected text-only production library"
if grep -qE '^[[:space:]]*"r2_buckets"' library/wrangler.jsonc; then
  fail "text-only production must not bind R2"
fi
# Committed-config invariants (a stray edit must not ship a test-mode or open-by-default release).
grep -qE '"ENVIRONMENT":[[:space:]]*"production"' rooms/wrangler.jsonc || fail "rooms/wrangler.jsonc: ENVIRONMENT is not production"
grep -qE '"ROOM_AUTH":[[:space:]]*"bff"' rooms/wrangler.jsonc || fail "rooms/wrangler.jsonc: ROOM_AUTH is not bff"
grep -qE '"redact_query_string":[[:space:]]*true' rooms/wrangler.jsonc || fail "rooms/wrangler.jsonc: query redaction is not enabled"
grep -qE '"invocation_logs":[[:space:]]*false' rooms/wrangler.jsonc || fail "rooms/wrangler.jsonc: invocation logs are not disabled"
grep -qE '^[[:space:]]*"observability":[[:space:]]*\{[[:space:]]*"enabled":[[:space:]]*false' library/wrangler.jsonc || fail "library/wrangler.jsonc: observability is not disabled"
grep -qE '^[[:space:]]*"observability":[[:space:]]*\{[[:space:]]*"enabled":[[:space:]]*false' wrangler.jsonc || fail "wrangler.jsonc: observability is not disabled"
if grep -qE '"destinations"' rooms/wrangler.jsonc library/wrangler.jsonc wrangler.jsonc; then
  fail "worker configs must not declare observability destinations"
fi
if grep -qE '^[[:space:]]*"PREVIEW_MODE"[[:space:]]*:' library/wrangler.jsonc; then
  grep -qE '^[[:space:]]*"PREVIEW_MODE"[[:space:]]*:[[:space:]]*"closed"' library/wrangler.jsonc || fail "library/wrangler.jsonc: committed PREVIEW_MODE is not closed"
fi
SECRETS="$($WR secret list --format json -c library/wrangler.jsonc)" || fail "cannot list library secrets"
for name in OIDC_CLIENT_SECRET BFF_TOKEN_KEY ERASURE_PEPPER TEXT_ONLY_RECEIPT PUB_KEY_SECRET PREVIEW_MODE PREVIEW_ALLOWLIST; do
  grep -q "\"$name\"" <<<"$SECRETS" || fail "library secret $name is not set (names only are checked)"
done
bun install --frozen-lockfile
# Default 1 shows sign-in publicly; pass VITE_MQ_OPEN=0 for a rollback/preview build.
VITE_MQ_OPEN="${VITE_MQ_OPEN:-1}" bun run build:production # a red build stops here, before any deploy

# smoke METHOD PATH WANT_STATUS WANT_BODY_FRAGMENT [JSON_BODY]: retried 6 x 5 s (a new version takes seconds to propagate)
smoke() {
  local method="$1" path="$2" want="$3" fragment="$4" data="${5:-}" attempt out code
  for attempt in 1 2 3 4 5 6; do
    if [ -n "$data" ]; then
      out="$(curl -s -X "$method" -H 'content-type: application/json' --data "$data" -w '\n%{http_code}' "$ORIGIN$path" || true)"
    else
      out="$(curl -s -X "$method" -w '\n%{http_code}' "$ORIGIN$path" || true)"
    fi
    code="${out##*$'\n'}"
    if [ "$code" = "$want" ] && grep -q -- "$fragment" <<<"$out"; then
      echo "ok: $method $path -> $code ($fragment)"
      return 0
    fi
    [ "$attempt" = 6 ] && fail "smoke $method $path: got $code, want $want containing $fragment"
    sleep 5
  done
}
version() { grep -oE 'Current Version ID: [0-9a-f-]+' "$LOG" | tail -1 | cut -d' ' -f4; }

# ---- 1. library (additive migrations only, then the Worker) --------------------------------------
$WR d1 migrations apply meowquiz-library --remote -c library/wrangler.jsonc
$WR deploy -c library/wrangler.jsonc | tee "$LOG"
LIBRARY_VERSION="$(version)"
[ -n "$LIBRARY_VERSION" ] || fail "library deploy printed no version id"
# 401 with the LIBRARY's JSON body proves the route beat the static Worker's Custom Domain.
smoke GET /api/auth/session 401 '"code"'

# ---- 2. rooms ------------------------------------------------------------------------------------
$WR deploy -c rooms/wrangler.jsonc | tee "$LOG"
ROOMS_VERSION="$(version)"
[ -n "$ROOMS_VERSION" ] || fail "rooms deploy printed no version id"
smoke GET /api/rooms/mine 401 '"error":"UNAUTHENTICATED"'
smoke POST /api/join 400 '"error"' '{}'

# ---- 3. frontend (the single production build in dist/) ------------------------------------------
$WR deploy | tee "$LOG"
FRONTEND_VERSION="$(version)"
[ -n "$FRONTEND_VERSION" ] || fail "frontend deploy printed no version id"
smoke GET / 200 '<'
smoke GET /remote 200 '<'
smoke GET /viewer 200 '<'

# ---- 4. record these in the wave ledger ----------------------------------------------------------
echo "sha: $(git rev-parse HEAD)"
echo "library version: $LIBRARY_VERSION"
echo "rooms version: $ROOMS_VERSION"
echo "frontend version: $FRONTEND_VERSION"
echo "deployed production $(git rev-parse --short HEAD)"
