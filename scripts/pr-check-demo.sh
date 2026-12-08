#!/usr/bin/env bash
# Local simulation of the pull request check: builds a "base" and a "head" tree
# from the fixtures in a temporary folder and runs `contractpulse pr-check` on
# them. The report is labelled as a simulation; no pull request is involved.
#
# Usage: scripts/pr-check-demo.sh   (after `pnpm build`)
set -euo pipefail

repo="$(cd "$(dirname "$0")/.." && pwd)"
cli="$repo/packages/cli/dist/index.js"
if [ ! -f "$cli" ]; then
  echo "build the CLI first: pnpm --filter @contractpulse/cli build" >&2
  exit 2
fi

work="$(mktemp -d)"
trap 'rm -rf "$work"' EXIT
mkdir -p "$work/base/events" "$work/head/events" "$work/base/api" "$work/head/api"

# Base: the published v1 contracts.
cp "$repo/fixtures/contracts/orders.created.v1.schema.json" "$work/base/events/orders.created.schema.json"
cp "$repo/fixtures/contracts/orders-api.v1.openapi.json" "$work/base/api/orders.openapi.json"

# Head: the event's proposed v2, and the API with its keys reordered (no real change).
cp "$repo/fixtures/changes/orders.created.v2.schema.json" "$work/head/events/orders.created.schema.json"
cp "$repo/fixtures/equivalent/orders-api.v1.reordered.openapi.json" "$work/head/api/orders.openapi.json"

set +e
node "$cli" pr-check --base "$work/base" --head "$work/head" --simulation --title "Contract check (local simulation)" "$@"
status=$?
set -e
echo "exit code: $status (0 passed, 1 failed on --fail-on, 3 invalid contract)" >&2
exit "$status"
