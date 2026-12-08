#!/usr/bin/env bash
# Runs the WebKit (and Firefox, if asked) cross-browser smoke in the official Playwright
# container. WebKit needs system libraries this repo never installs on a developer host.
#   bun run build && bun run e2e:webkit            # webkit project
#   bun run build && bun run e2e:webkit -- --project=firefox
# The dist server runs on the host (bun); the container reaches it over the host network.
set -euo pipefail
cd "$(dirname "$0")/.."
RUNTIME="${CONTAINER_RUNTIME:-$(command -v docker || command -v podman || true)}"
[ -n "$RUNTIME" ] || { echo "ERROR: no docker or podman found; run the same command on a machine that has one (or in CI)." >&2; exit 2; }
mkdir -p test-results
[ -d dist ] || { echo "ERROR: dist/ missing; run 'bun run build' first." >&2; exit 2; }
VERSION="$(bun -e 'console.log(require("./package.json").devDependencies["@playwright/test"])')"
IMAGE="mcr.microsoft.com/playwright:v${VERSION}-noble"
# node_modules may live above a git worktree; mount whichever one resolves @playwright/test.
RESOLVED="$(bun -e 'console.log(require.resolve("@playwright/test/package.json"))')"
NODE_MODULES="${RESOLVED%%/node_modules/*}/node_modules"
ARGS=("$@")
[ "${#ARGS[@]}" -gt 0 ] || ARGS=(--project=webkit)

bun tools/serve-dist.ts &
SERVER=$!
trap 'kill "$SERVER" 2>/dev/null || true' EXIT
for _ in $(seq 1 50); do curl -fsS http://127.0.0.1:4173/ >/dev/null 2>&1 && break; sleep 0.2; done

# Runs as the invoking user so nothing in the checkout ends up root-owned.
"$RUNTIME" run --rm --network host --ipc=host --user "$(id -u):$(id -g)" -e HOME=/tmp \
  -e PW_EXTERNAL_SERVER=1 -e CI=1 \
  -v "$PWD":/work -v "$NODE_MODULES":/work/node_modules:ro \
  -w /work "$IMAGE" \
  node node_modules/@playwright/test/cli.js test -c playwright.cross.config.ts "${ARGS[@]}"
