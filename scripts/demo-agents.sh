#!/usr/bin/env bash
# The bench story with the REAL agents, in one command (phase 6B): a thin
# wrapper over scripts/demo-bench.sh's agents mode.
#   ./scripts/demo-agents.sh --scenario <name> [--runs live|recorded]
# Costs real money: this command accepts the worst case (the sum of every
# role's budget cap in docs/qa-team/roster.json), exactly like typing
# --agents --yes yourself. It needs the claude CLI and ANTHROPIC_API_KEY in
# the environment (the key is never read from a file).
set -euo pipefail
cd "$(dirname "$0")/.."
exec scripts/demo-bench.sh --agents --yes "$@"
