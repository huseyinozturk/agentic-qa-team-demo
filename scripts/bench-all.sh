#!/usr/bin/env bash
# Plays every scenario that has an expected.yaml, in alphabetical order, without
# touching the owner's applied scenario or results/: its own MOCK_STATE_DIR and
# BUNDLE_DIR live in one temp folder (removed on every exit path).
# One line per scenario (perfect + damaged score and verdict from the contract
# lines); the last line is BENCH: all <n> perfect runs scored 100 (exit 0) or
# BENCH: FAILED <names> (exit 1).
set -euo pipefail
cd "$(dirname "$0")/.."

TMP=$(mktemp -d)
trap 'rm -rf "$TMP"' EXIT INT TERM

SCEN_DIR=$(node -e 'const p=require("path");process.stdout.write(p.resolve(process.env.SCENARIOS_DIR||"scenarios"))')
if [ ! -d "$SCEN_DIR" ]; then echo "no scenarios folder: $SCEN_DIR"; exit 2; fi

NAMES=()
for d in "$SCEN_DIR"/*/; do
  n=$(basename "$d")
  [ -f "$d/expected.yaml" ] && NAMES+=("$n")
done
if [ "${#NAMES[@]}" -eq 0 ]; then echo "no scenarios with an expected.yaml in $SCEN_DIR"; exit 2; fi
# alphabetical order
IFS=$'\n' sorted=($(sort <<<"${NAMES[*]}")); unset IFS

echo "BENCH: ${#sorted[@]} scenario(s), recorded perfect runs (bundle in $TMP)"
FAILED=()
for name in "${sorted[@]}"; do
  out=$(MOCK_STATE_DIR="$TMP/state" BUNDLE_DIR="$TMP/bundle" scripts/demo-bench.sh --scenario "$name" --quiet) || { FAILED+=("$name"); echo "$name demo failed"; continue; }
  perfect=$(printf '%s\n' "$out" | sed -E -n 's/^SCORECARD .* score=([0-9]+) verdict=(PASS|FAIL)$/\1 \2/p')
  damaged=$(printf '%s\n' "$out" | sed -E -n 's/^DAMAGED .* score=([0-9]+) verdict=(PASS|FAIL)$/\1 \2/p')
  echo "$name perfect=[$perfect] damaged=[$damaged]"
  ok=$(printf '%s\n' "$out" | sed -E -n 's/^SCORECARD .* score=100 verdict=PASS$/1/p')
  [ "$ok" = "1" ] || FAILED+=("$name")
done

if [ "${#FAILED[@]}" -eq 0 ]; then
  echo "BENCH: all ${#sorted[@]} perfect runs scored 100"
  exit 0
else
  echo "BENCH: FAILED ${FAILED[*]}"
  exit 1
fi
