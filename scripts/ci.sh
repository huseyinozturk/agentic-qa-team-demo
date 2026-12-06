#!/usr/bin/env bash
set -euo pipefail

cd "$(dirname "$0")/.."

npx tsc -p v2/tsconfig.json --noEmit
npm test
node gates/verify.mjs
node v2/contracts.ts --check
./scripts/privacy-check.sh

if [ -f "$HOME/qa-v2-benchmark/bench.ts" ]; then
  node "$HOME/qa-v2-benchmark/bench.ts" check
fi
