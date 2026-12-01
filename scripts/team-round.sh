#!/usr/bin/env bash
# One real team round in the workspace, for the with/without-skills comparison
# (docs/skills-plan.md): refresh to a scenario, optionally park the team's skills,
# then strategy, watcher, analyst, engineer (test-id table, then web), runner
# (live), lead; score; round report.
#
#   scripts/team-round.sh <scenario> <on|off> [options]
#     --fresh              reset and init the workspace first, then run the lead's
#                          strategy step and accept it as proposed
#     --strategy-from DIR  with --fresh: reuse the accepted strategy saved in DIR
#                          (a --save folder) instead of running the strategy step
#     --from STEP --base DIR
#                          partial round: a fresh workspace gets the outputs of the
#                          steps before STEP from DIR (a --save folder), then only
#                          STEP and the later steps run. The strategy comes from
#                          DIR too. STEP: watcher analyst testids web live lead
#     --save DIR           after the round, save docs/, e2e/, results/, .runs/,
#                          the score, the round report and round.txt (scenario,
#                          skills, fingerprint of the inputs) into DIR;
#                          --base/--strategy-from refuse a DIR saved from another
#                          scenario, from other inputs or without a fingerprint
#     --watch              record the live test runs for the panel's Watch page
#                          (~/qa-workspace/recordings, or QA_SHOW_DIR)
#     --dry                prepare the workspace (reset, restore, refresh, the
#                          saved strategy) and list the steps; no model, no stack
#
# Real models: a full round costs about $3.5 API-equivalent and 8-10 minutes on
# the plan; a partial round from "lead" about a quarter of that. Ask the owner
# before running it. Skills parked with "off" are moved to a temp folder;
# `node scripts/workspace.ts refresh` reinstalls them on the next round.
set -u
usage() { sed -n 2,30p "$0" | sed 's/^# \{0,1\}//' >&2; exit 2; }
SCEN=${1:-}; SKILLS=${2:-}
[ -n "$SCEN" ] && [ -n "$SKILLS" ] || usage
case "$SKILLS" in on|off) ;; *) usage ;; esac
shift 2
DRY=0; FRESH=0; STRAT_FROM=""; FROM=""; BASE=""; SAVE=""
while [ $# -gt 0 ]; do
  case "$1" in
    --fresh) FRESH=1; shift ;;
    --strategy-from) STRAT_FROM=${2:?}; shift 2 ;;
    --from) FROM=${2:?}; shift 2 ;;
    --base) BASE=${2:?}; shift 2 ;;
    --save) SAVE=${2:?}; shift 2 ;;
    --watch) export QA_SHOW_DIR="${QA_SHOW_DIR:-$HOME/qa-workspace/recordings}"; shift ;;
    --dry) DRY=1; shift ;;
    *) usage ;;
  esac
done
STEPS=(watcher analyst testids web live lead)
step_cmd() {
  case "$1" in
    watcher) echo "watcher" ;;
    analyst) echo "analyst" ;;
    testids) echo "automation-engineer" ;;
    web) echo "automation-engineer --step web" ;;
    live) echo "runner --step live" ;;
    lead) echo "qa-lead" ;;
  esac
}
# what each step leaves behind, relative to the workspace (restored by --from)
step_outputs() {
  case "$1" in
    watcher) echo "docs/qa-team/watch" ;;
    analyst) echo "docs/cases" ;;
    testids) echo "docs/qa-team/testid-requests.md" ;;
    web) echo "e2e docs/qa-team/automation" ;;
    live) echo "docs/qa-team/runs results" ;;
  esac
}
if [ -n "$FROM" ]; then
  [ -n "$BASE" ] || { echo "--from needs --base DIR" >&2; exit 2; }
  step_cmd "$FROM" | grep -q . || { echo "unknown step: $FROM (watcher analyst testids web live lead)" >&2; exit 2; }
  FRESH=1; STRAT_FROM=$BASE
fi
for d in "$STRAT_FROM" "$BASE"; do
  [ -z "$d" ] || [ -f "$d/docs/qa-team/lead/strategy-decision.json" ] || { echo "no saved strategy in $d (docs/qa-team/lead/strategy-decision.json)" >&2; exit 2; }
done
[ -z "$STRAT_FROM" ] || [ "$FRESH" = 1 ] || { echo "--strategy-from needs --fresh" >&2; exit 2; }
for d in "$STRAT_FROM" "$BASE"; do # a saved round names its scenario: never mix two
  [ -n "$d" ] && [ -f "$d/round.txt" ] || continue
  saved=$(sed -n 's/^scenario=//p' "$d/round.txt")
  [ "$saved" = "$SCEN" ] || { echo "$d was saved from scenario $saved, not $SCEN" >&2; exit 2; }
done

ROOT=$(cd "$(dirname "$0")/.." && pwd)
cd "$ROOT"
# the inputs the team will read, before anything is reset: outputs written from
# other inputs would be judged against rules their author never saw
FPDIR=$(mktemp -d)
node scripts/arena.ts build --scenario "$SCEN" --out "$FPDIR/arena" > "$FPDIR/build.log" 2>&1 || { tail -3 "$FPDIR/build.log" >&2; exit 2; }
INPUTS_SHA=$(node scripts/inputs-fingerprint.ts "$FPDIR/arena/inputs") || exit 2
rm -rf "${FPDIR:?}"
for d in "$STRAT_FROM" "$BASE"; do
  [ -n "$d" ] || continue
  saved=$(sed -n 's/^inputs=//p' "$d/round.txt" 2>/dev/null)
  [ -n "$saved" ] || { echo "$d has no inputs fingerprint (round.txt): it cannot be checked against today's sources" >&2; exit 2; }
  [ "$saved" = "$INPUTS_SHA" ] || { echo "the sources changed since $d was saved: run a new full round" >&2; exit 2; }
done
export TEAM_CONFIG=${TEAM_CONFIG:-$ROOT/.mock-state/team.json}
WS=${QA_WORKSPACE:-$HOME/qa-workspace/tokenmart}
pay() { node -e "fetch('http://127.0.0.1:4021/admin/state').then(r=>r.text()).then(t=>console.log('payment:',t)).catch(()=>console.log('payment: unreachable'))"; }
restore() { # restore <relative path> from BASE/STRAT_FROM into the workspace
  local src=$1 p=$2
  [ -e "$src/$p" ] || { echo "  (not in the base: $p)"; return; }
  rm -rf "${WS:?}/$p"
  mkdir -p "$(dirname "$WS/$p")"
  cp -R "$src/$p" "$WS/$p"
  echo "  restored $p"
}
limit_stop() { case "$1" in *failed*limit*) echo "ROUND STOPPED: plan limit ($1)"; exit 3 ;; esac; }

echo "ROUND scenario=$SCEN skills=$SKILLS fresh=$FRESH from=${FROM:-start} start=$(date -u +%FT%TZ)"
if [ "$FRESH" = 1 ]; then
  node scripts/workspace.ts reset --yes 2>&1 | tail -1
  node scripts/workspace.ts init --scenario "$SCEN" 2>&1 | tail -1
fi
if [ -n "$FROM" ]; then
  echo "restoring the outputs before $FROM from $BASE"
  for s in "${STEPS[@]}"; do
    [ "$s" = "$FROM" ] && break
    for p in $(step_outputs "$s"); do restore "$BASE" "$p"; done
  done
fi
node scripts/workspace.ts refresh --scenario "$SCEN" | tail -1
# the workspace refresh does not touch the app: apply the scenario to the stack
# (flags, data, integration modes, catalog sync); the stack must be running
[ "$DRY" = 1 ] || node control/cli.ts scenario apply "$SCEN" | tail -5
node -e "import('./scripts/workspace.ts').then(m=>{m.ensurePapercuts(process.argv[1]);console.log('papercuts ready')})" "$WS"
if [ "$SKILLS" = "off" ] && [ "$DRY" = 1 ]; then
  echo "DRY would park the skills"
elif [ "$SKILLS" = "off" ]; then
  PARK=$(mktemp -d)
  mv "$WS/.claude/skills" "$PARK/skills"
  echo "skills parked in $PARK"
fi
ls "$WS/.claude/skills" 2>/dev/null | tr '\n' ' '; echo "<- skills in the workspace"
if [ -n "$STRAT_FROM" ]; then
  echo "reusing the accepted strategy from $STRAT_FROM"
  restore "$STRAT_FROM" docs/qa-team/lead/strategy.json
  restore "$STRAT_FROM" docs/qa-team/lead/strategy-decision.json
  # the strategy task's status (done), which the refresh reset to to-do
  for f in "$STRAT_FROM"/docs/qa-team/lead/tasks/*-bench-qa-lead-strategy.md; do
    [ -f "$f" ] && restore "$STRAT_FROM" "docs/qa-team/lead/tasks/$(basename "$f")"
  done
elif [ "$FRESH" = 1 ] && [ "$DRY" = 1 ]; then
  echo "DRY would run: qa-lead --step strategy, then accept it"
elif [ "$FRESH" = 1 ]; then
  s=$(date +%s)
  line=$(node scripts/workspace.ts run-role qa-lead --step strategy 2>&1 | tail -1)
  echo "$line"
  echo "STEP strategy WALL_SECONDS=$(( $(date +%s) - s ))"
  limit_stop "$line"
  node scripts/workspace.ts strategy-decide --accept 2>&1 | tail -1
fi
node scripts/workspace.ts strategy | tail -1

started=0; [ -z "$FROM" ] && started=1
for s in "${STEPS[@]}"; do
  [ "$s" = "$FROM" ] && started=1
  [ "$started" = 1 ] || continue
  step=$(step_cmd "$s")
  if [ "$DRY" = 1 ]; then echo "DRY would run: $step"; continue; fi
  t=$(date +%s)
  # shellcheck disable=SC2086
  line=$(node scripts/workspace.ts run-role $step 2>&1 | tail -1)
  echo "$line"
  echo "STEP $step WALL_SECONDS=$(( $(date +%s) - t ))"
  # a plan limit fails every later step in a second or two: stop, do not score an empty round
  limit_stop "$line"
  tail -1 "$WS/docs/qa-team/cost.tsv"
  pay
  # which cases to automate is not the engineer's choice: work that leaves ready
  # cases out goes back once; after that the round stops, so that the runner and
  # the lead never work on a part of it
  if [ "$s" = "web" ]; then
    LEFT=$(node scripts/unwritten-cases.ts "$WS"); code=$?
    if [ "$code" = 1 ]; then
      echo "WEB INCOMPLETE: $(echo "$LEFT" | wc -l | tr -d ' ') ready cases left out, sent back once: $(echo "$LEFT" | tr '\n' ' ')"
      t=$(date +%s)
      # shellcheck disable=SC2086
      line=$(node scripts/workspace.ts run-role $step 2>&1 | tail -1)
      echo "$line"
      echo "STEP $step (sent back) WALL_SECONDS=$(( $(date +%s) - t ))"
      limit_stop "$line"
      tail -1 "$WS/docs/qa-team/cost.tsv"
      LEFT=$(node scripts/unwritten-cases.ts "$WS"); code=$?
    fi
    case "$code" in
      0) echo "WEB COMPLETE: every ready case has a spec or a named need" ;;
      1) echo "ROUND STOPPED: $(echo "$LEFT" | wc -l | tr -d ' ') ready cases still left out after one return: $(echo "$LEFT" | tr '\n' ' ')"; exit 4 ;;
      *) echo "ROUND STOPPED: the ready cases could not be checked"; exit 4 ;;
    esac
  fi
done
[ "$DRY" = 1 ] && { echo "DRY END (nothing ran)"; exit 0; }
node scripts/workspace.ts score | tail -2
node scripts/workspace.ts report | tail -1
if [ -n "$SAVE" ]; then
  mkdir -p "$SAVE"
  for p in docs e2e results .runs; do rm -rf "${SAVE:?}/$p"; [ -e "$WS/$p" ] && cp -R "$WS/$p" "$SAVE/$p"; done
  node scripts/workspace.ts score --json > "$SAVE/score.json" 2>&1
  node scripts/workspace.ts report --json > "$SAVE/report.json" 2>&1
  printf 'inputs=%s\n' "$INPUTS_SHA" > "$SAVE/round.txt"
  printf 'scenario=%s\nskills=%s\nfrom=%s\nbase=%s\nsaved=%s\n' "$SCEN" "$SKILLS" "${FROM:-start}" "$BASE" "$(date -u +%FT%TZ)" >> "$SAVE/round.txt"
  echo "saved the round in $SAVE"
fi
echo "ROUND END $(date -u +%FT%TZ)"
