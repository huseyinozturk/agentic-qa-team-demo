#!/usr/bin/env bash
# Runs the gate of one phase:  ./gates/run.sh 0 | 1a | 1b | 1c | 2a | 2b
# A phase is finished only when this prints "GATE PASSED" and all earlier gates still pass.
# On success it also leaves a marker file (.mock-state/gate-passed/<phase>) that tools can wait for.
set -u
cd "$(dirname "$0")/.."
phase=${1:?usage: ./gates/run.sh <phase>}
node gates/verify.mjs || exit 1
file="gates/phase-${phase}.test.ts"
[ -f "$file" ] || { echo "no gate for phase $phase"; exit 2; }
if node --test "$file"; then
  mkdir -p "${MOCK_STATE_DIR:-.mock-state}/gate-passed"
  date -u +%Y-%m-%dT%H:%M:%SZ > "${MOCK_STATE_DIR:-.mock-state}/gate-passed/${phase}"
  echo; echo "GATE PASSED: phase $phase"
else
  echo; echo "GATE FAILED: phase $phase (read the first failing test, fix it, run again)"; exit 1
fi
