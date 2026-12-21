#!/usr/bin/env bash
set -euo pipefail

cd "$(dirname "$0")/.."

npx tsc -p v2/tsconfig.json --noEmit
npm test
node v2/contracts.ts --check
node v2/skills/test-case-design/render.ts --check
./scripts/privacy-check.sh

if [ -f "$HOME/qa-v2-benchmark/bench.ts" ]; then
  node "$HOME/qa-v2-benchmark/bench.ts" check
fi
