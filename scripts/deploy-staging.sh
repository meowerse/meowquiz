#!/usr/bin/env bash
# One-command STAGING deploy of connected MeowQuiz: ONE Worker (meowquiz-rooms-staging) serving the
# staging app + the rooms API on /api/*. Run from a clean checkout of origin/main.
# Env: VITE_MQ_OIDC_CLIENT_ID (required, public OAuth client id), CLOUDFLARE_API_TOKEN and
# CLOUDFLARE_ACCOUNT_ID (never in this repo), STAGING_ORIGIN (optional override).
set -euo pipefail
cd "$(dirname "$0")/.."
ORIGIN="${STAGING_ORIGIN:-https://meowquiz-rooms-staging.alxnko.workers.dev}"
[[ "$ORIGIN" =~ ^https://[A-Za-z0-9.-]+\.(workers|alxnko)\.(dev)(/)?$ ]] || { echo "ERROR: STAGING_ORIGIN must be https on *.workers.dev or *.alxnko.dev" >&2; exit 1; }
CLIENT_ID="${VITE_MQ_OIDC_CLIENT_ID:-}"
[ -n "$CLIENT_ID" ] || { echo "ERROR: VITE_MQ_OIDC_CLIENT_ID is empty" >&2; exit 1; }
git fetch -q origin
[ "$(git rev-parse HEAD)" = "$(git rev-parse origin/main)" ] || { echo "ERROR: HEAD is not origin/main" >&2; exit 1; }
[ -z "$(git status --porcelain)" ] || { echo "ERROR: working tree not clean" >&2; exit 1; }
bun install --frozen-lockfile
export STAGING_ORIGIN="$ORIGIN"
bun run build:staging
LOG="$(mktemp)"
trap 'rm -f "$LOG"' EXIT
bunx wrangler@4.171.1 deploy -c rooms/wrangler.staging.jsonc \
  --var "AUTH_CLIENT_ID:$CLIENT_ID" --var "ALLOWED_ORIGINS:$ORIGIN" | tee "$LOG"
# Live checks (the new version can take a few seconds to propagate): app 200, rooms API reached.
# /api/rooms/mine without a token answers 401 when Auth is configured (503 = client id not applied).
for attempt in 1 2 3 4 5 6; do
  app="$(curl -s -o /dev/null -w '%{http_code}' "$ORIGIN/")"
  api="$(curl -s -o /dev/null -w '%{http_code}' "$ORIGIN/api/rooms/mine")"
  [ "$app" = 200 ] && [ "$api" = 401 ] && break
  [ "$attempt" = 6 ] && { echo "ERROR: live check failed: / -> $app (want 200), /api/rooms/mine -> $api (want 401)" >&2; exit 1; }
  sleep 5
done
echo "live: / 200, /api/rooms/mine 401 at $ORIGIN"
echo "version: $(grep -oE 'Current Version ID: [0-9a-f-]+' "$LOG" | tail -1 | cut -d' ' -f4)"
echo "deployed staging $(git rev-parse --short HEAD)"
