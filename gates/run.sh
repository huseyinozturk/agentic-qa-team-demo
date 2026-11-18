#!/usr/bin/env bash
# Runs the gate of one phase:  ./gates/run.sh 0 | 1a | 1b | 1c
# A phase is finished only when this prints "GATE PASSED" and all earlier gates still pass.
set -u
cd "$(dirname "$0")/.."
phase=${1:?usage: ./gates/run.sh <0|1a|1b|1c>}
node gates/verify.mjs || exit 1
file="gates/phase-${phase}.test.ts"
[ -f "$file" ] || { echo "no gate for phase $phase"; exit 2; }
if node --test "$file"; then echo; echo "GATE PASSED: phase $phase"; else echo; echo "GATE FAILED: phase $phase (read the first failing test, fix it, run again)"; exit 1; fi
