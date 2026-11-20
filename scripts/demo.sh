#!/usr/bin/env bash
# The demo dispatcher.
#   ./scripts/demo.sh                     plays the story that fits the state:
#                                          - a scenario with an answer key applied -> the bench story
#                                          - otherwise -> the classic six-phase story
#   ./scripts/demo.sh --classic [...]     always the classic story (the old demo, unchanged)
#   ./scripts/demo.sh --scenario <name>   always the bench story on that scenario
# All other options pass through to the chosen script; exit codes pass through.
set -euo pipefail
cd "$(dirname "$0")/.."

ARGS=("$@")
# no arguments at all: dispatch without passing a phantom empty option
if [ ${#ARGS[@]} -eq 0 ]; then
  APPLIED=$(node control/cli.ts scenario status 2>/dev/null | node -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>{try{const j=JSON.parse(s);process.stdout.write(j.scenario??"")}catch{}})' || true)
  # the applied scenario may live in the repository or in the owner's custom
  # folder; ask the control plane where (an unknown name has no key)
  SCEN_PATH=$(node control/cli.ts scenario path "$APPLIED" 2>/dev/null) || SCEN_PATH=""
  if [ -n "$APPLIED" ] && [ -n "$SCEN_PATH" ] && [ -f "$SCEN_PATH/expected.yaml" ]; then
    exec scripts/demo-bench.sh
  fi
  exec scripts/demo-classic.sh
fi

# --classic: run the classic script with the remaining arguments (without --classic)
for ((i=0; i<${#ARGS[@]}; i++)); do
  if [ "${ARGS[$i]}" = "--classic" ]; then
    PASSTHRU=()
    for ((j=0; j<${#ARGS[@]}; j++)); do
      if [ "$j" != "$i" ]; then PASSTHRU+=("${ARGS[$j]}"); fi
    done
    if [ ${#PASSTHRU[@]} -eq 0 ]; then
      exec scripts/demo-classic.sh
    fi
    exec scripts/demo-classic.sh "${PASSTHRU[@]}"
  fi
done

# --scenario <name>: run the bench story with all arguments (it applies the scenario itself)
for ((i=0; i<${#ARGS[@]}; i++)); do
  if [ "${ARGS[$i]}" = "--scenario" ]; then
    exec scripts/demo-bench.sh "${ARGS[@]}"
  fi
done

# else: the applied scenario decides (control scenario status honours MOCK_STATE_DIR)
APPLIED=$(node control/cli.ts scenario status 2>/dev/null | node -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>{try{const j=JSON.parse(s);process.stdout.write(j.scenario??"")}catch{}})' || true)
# the applied scenario may live in the repository or in the owner's custom
# folder; ask the control plane where (an unknown name has no key)
SCEN_PATH=$(node control/cli.ts scenario path "$APPLIED" 2>/dev/null) || SCEN_PATH=""
if [ -n "$APPLIED" ] && [ -n "$SCEN_PATH" ] && [ -f "$SCEN_PATH/expected.yaml" ]; then
  exec scripts/demo-bench.sh "${ARGS[@]}"
fi

# nothing applied, or an applied scenario without an answer key: the classic story
exec scripts/demo-classic.sh "${ARGS[@]}"
