#!/usr/bin/env bash
# Deploy the web build to Cloudflare (Workers static assets). Build from a clean checkout of origin/main.
# CLOUDFLARE_API_TOKEN / CLOUDFLARE_ACCOUNT_ID must be in the environment (never in this repo).
set -euo pipefail
cd "$(dirname "$0")/.."
git fetch -q origin
[ "$(git rev-parse HEAD)" = "$(git rev-parse origin/main)" ] || { echo "ERROR: HEAD is not origin/main" >&2; exit 1; }
[ -z "$(git status --porcelain)" ] || { echo "ERROR: working tree not clean" >&2; exit 1; }
bun install --frozen-lockfile
bun run build
bunx wrangler@4.171.1 deploy
echo "deployed $(git rev-parse --short HEAD)"
