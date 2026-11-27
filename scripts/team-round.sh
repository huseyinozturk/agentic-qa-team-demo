#!/usr/bin/env bash
# One real team round in the workspace, for the with/without-skills comparison
# (docs/skills-plan.md): refresh to a scenario, optionally park the team's skills,
# then strategy, watcher, analyst, engineer (test-id table, then web), runner
# (live), lead; score; round report.
#   scripts/team-round.sh <scenario> <on|off>
# Real models: each round costs about $2 and 6-7 minutes (subscription limit).
# Ask the owner before running it. Skills parked with "off" are moved to a temp
# folder; `node scripts/workspace.ts refresh` reinstalls them on the next round.
set -u
SCEN=${1:?usage: team-round.sh <scenario> <on|off>}
SKILLS=${2:?usage: team-round.sh <scenario> <on|off>}
ROOT=$(cd "$(dirname "$0")/.." && pwd)
cd "$ROOT"
export TEAM_CONFIG=${TEAM_CONFIG:-$ROOT/.mock-state/team.json}
WS=${QA_WORKSPACE:-$HOME/qa-workspace/tokenmart}
pay() { node -e "fetch('http://127.0.0.1:4021/admin/state').then(r=>r.text()).then(t=>console.log('payment:',t)).catch(()=>console.log('payment: unreachable'))"; }
echo "ROUND scenario=$SCEN skills=$SKILLS start=$(date -u +%FT%TZ)"
node scripts/workspace.ts refresh --scenario "$SCEN" | tail -1
# the workspace refresh does not touch the app: apply the scenario to the stack
# (flags, data, integration modes, catalog sync); the stack must be running
node control/cli.ts scenario apply "$SCEN" | tail -5
node -e "import('./scripts/workspace.ts').then(m=>{m.ensurePapercuts(process.argv[1]);console.log('papercuts ready')})" "$WS"
if [ "$SKILLS" = "off" ]; then
  PARK=$(mktemp -d)
  mv "$WS/.claude/skills" "$PARK/skills"
  echo "skills parked in $PARK"
fi
ls "$WS/.claude/skills" 2>/dev/null | tr '\n' ' '; echo "<- skills in the workspace"
node scripts/workspace.ts strategy | tail -1
# the engineer first writes the test-id table (its role brief), then the web specs
for step in "watcher" "analyst" "automation-engineer" "automation-engineer --step web" "runner --step live" "qa-lead"; do
  s=$(date +%s)
  # shellcheck disable=SC2086
  line=$(node scripts/workspace.ts run-role $step 2>&1 | tail -1)
  echo "$line"
  echo "STEP $step WALL_SECONDS=$(( $(date +%s) - s ))"
  # a plan limit fails every later step in a second or two: stop, do not score an empty round
  case "$line" in
    *failed*limit*) echo "ROUND STOPPED: plan limit ($line)"; exit 3 ;;
  esac
  tail -1 "$WS/docs/qa-team/cost.tsv"
  pay
done
node scripts/workspace.ts score | tail -1
node scripts/workspace.ts report | tail -1
echo "ROUND END $(date -u +%FT%TZ)"
