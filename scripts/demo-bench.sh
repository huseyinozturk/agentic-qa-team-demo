#!/usr/bin/env bash
# The bench story: the QA team's demo plays on the TokenMart test bench.
#   ./scripts/demo-bench.sh --scenario <name>   the recorded perfect team, scored against expected.yaml
#   ./scripts/demo-bench.sh --agents --yes      the real agents, in an arena (phase 5B)
#   ./scripts/demo-bench.sh --agents --yes --runs live    the same, with a live web run
#   ./scripts/demo-bench.sh --quiet            hide headings and narration (never the contract lines)
#   ./scripts/demo-bench.sh --pause            wait for Enter between steps (for presenting)
# Options: --agents (needs --yes: without it the worst case is printed and nothing
# runs), --runs live|recorded (agents mode only, default recorded), --scenario <name>.
# The story must not change any tracked file: everything it writes goes to
# $BUNDLE_DIR (default results/bundle), the arena ($ARENA_DIR, default a temp
# folder removed on exit) and one temp folder removed on exit.
set -euo pipefail
cd "$(dirname "$0")/.."

# ---------------------------------------------------------------- options

SCENARIO=""; QUIET=0; PAUSE=0; AGENTS=0; YES=0; RUNS="recorded"; AUTH_FLAG=""
ARGS=("$@")
for ((i=0; i<${#ARGS[@]}; i++)); do
  case "${ARGS[$i]}" in
    --quiet) QUIET=1 ;;
    --pause) PAUSE=1 ;;
    --agents) AGENTS=1 ;;
    --yes) YES=1 ;;
    --runs) RUNS="${ARGS[$((i+1))]:-}"; i=$((i+1)) ;;
    --scenario) SCENARIO="${ARGS[$((i+1))]:-}"; i=$((i+1)) ;;
    --auth) AUTH_FLAG="${ARGS[$((i+1))]:-}"; i=$((i+1)) ;;
    *) echo "unknown option ${ARGS[$i]}"; exit 2 ;;
  esac
done
if [ "$RUNS" != "recorded" ] && [ "$RUNS" != "live" ]; then
  echo "unknown --runs mode: $RUNS (recorded or live)"; exit 2
fi
for A in "$AUTH_FLAG" "${QA_AUTH:-}"; do
  if [ -n "$A" ] && [ "$A" != "api" ] && [ "$A" != "subscription" ]; then
    echo "unknown --auth mode: $A (api or subscription)"; exit 2
  fi
done

# ---- the auth mode of this run (phase 6D)
# Without TEAM_CONFIG: exactly as in 6C - an explicit --auth or QA_AUTH wins,
# else api. With TEAM_CONFIG: the settings' effective auth is the default, and
# a locked team refuses api before the money gate, the claude check and any
# call. A locked run exports QA_API_LOCK=1 for the roles.
if [ -n "${TEAM_CONFIG:-}" ] && [ "$AGENTS" = 1 ]; then
  LOCKED=$(node scripts/team-config.ts locked 2>/dev/null) || {
    echo "the team settings cannot be read:"; node scripts/team-config.ts locked 2>&1 | head -3; exit 2; }
  SETTINGS_AUTH=$(node scripts/team-config.ts effective-auth 2>/dev/null) || {
    echo "the team settings cannot be read:"; node scripts/team-config.ts effective-auth 2>&1 | head -3; exit 2; }
  AUTH="${AUTH_FLAG:-${QA_AUTH:-$SETTINGS_AUTH}}"
  if [ "$LOCKED" = "true" ] && [ "$AUTH" = "api" ]; then
    echo "run-agent: api is locked - this team runs on the Claude login only (turn the lock off in the team settings)"
    exit 2
  fi
  if [ "$LOCKED" = "true" ]; then
    export QA_API_LOCK=1
  fi
else
  AUTH="${AUTH_FLAG:-${QA_AUTH:-api}}"
fi
export QA_AUTH="$AUTH"   # the auth mode the roles run with (opt-in, never automatic)

BUNDLE_DIR="${BUNDLE_DIR:-results/bundle}"

node -e 'const [a,b]=process.versions.node.split(".").map(Number); process.exit(a>22||(a===22&&b>=18)?0:1)' \
  || { echo "Node 22.18 or newer is required (found $(node -v))."; exit 2; }

# ---------------------------------------------------------------- the money and tool gates (agents mode, before anything runs)

if [ "$AGENTS" = 1 ]; then
  if [ "$YES" != 1 ]; then
    SUM=$(node -e 'const r=JSON.parse(require("fs").readFileSync("docs/qa-team/roster.json","utf8")).roles; console.log(Object.values(r).reduce((a,x)=>a+x.budgetUsd,0).toFixed(2))')
    if [ "$AUTH" = "subscription" ]; then
      echo "real agents cost real money: worst case \$${SUM} is API-equivalent - nothing is billed per token, the usage counts against the plan limits"
      echo "the login is checked (claude auth login), not an API key; add --yes to accept it; the old story with real agents is ./scripts/demo.sh --classic --agents"
    else
      echo "real agents cost real money: worst case \$${SUM} (the sum of every role's budget cap in docs/qa-team/roster.json)"
      echo "add --yes to accept it; the old story with real agents is ./scripts/demo.sh --classic --agents"
    fi
    exit 2
  fi
  command -v claude >/dev/null || { echo "run-agent: the claude CLI is not installed (see README, prerequisites)"; exit 2; }
  # in api mode a key is required; in subscription mode the login is checked
  # before anything runs (like the key in api mode): a machine with a login but
  # no key must never silently switch modes, and a key must not leak into a
  # subscription run
  if [ "$AUTH" = "api" ]; then
    [ -n "${ANTHROPIC_API_KEY:-}" ] || { echo "run-agent: ANTHROPIC_API_KEY is not set in the environment"; exit 2; }
  else
    LOGGED_IN=$(env -u ANTHROPIC_API_KEY claude auth status 2>/dev/null | node -e '
      let s = ""; process.stdin.on("data", (d) => (s += d)).on("end", () => {
        try { const j = JSON.parse(s); process.stdout.write(String(j.loggedIn === true)); }
        catch { process.stdout.write("false"); }
      });
    ') || LOGGED_IN="false"
    [ "$LOGGED_IN" = "true" ] || { echo "run-agent: not logged in - run \"claude auth login\" first (subscription mode uses the Claude login, not an API key)"; exit 2; }
  fi
fi

# ---------------------------------------------------------------- which scenario

if [ -n "$SCENARIO" ]; then
  # an explicit scenario: apply it first (it honours MOCK_STATE_DIR / SCENARIOS_DIR)
  node control/cli.ts scenario apply "$SCENARIO" >/dev/null || { echo "unknown scenario: $SCENARIO"; exit 2; }
else
  # no explicit scenario: use the applied one
  APPLIED=$(node control/cli.ts scenario status | node -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>{try{const j=JSON.parse(s);process.stdout.write(j.scenario??"")}catch{}})')
  if [ -z "$APPLIED" ]; then
    echo "no scenario applied (control scenario status) and no --scenario given; see ./scripts/demo.sh --classic for the classic story"; exit 2
  fi
  SCENARIO="$APPLIED"
fi

# the scenario must have an answer key: ask the control plane where the
# scenario lives (repository first, then the owner's custom folder)
SCEN_PATH=$(node control/cli.ts scenario path "$SCENARIO" 2>/dev/null) || { echo "unknown scenario: $SCENARIO"; exit 2; }
if [ ! -f "$SCEN_PATH/expected.yaml" ]; then
  echo "no answer key: $SCEN_PATH/expected.yaml does not exist (this scenario has no ground truth to score against)"; exit 2
fi

# ---------------------------------------------------------------- work places

# the bundle folder: refuse a non-empty folder that is not ours; else empty it
if [ -d "$BUNDLE_DIR" ] && [ -n "$(ls -A "$BUNDLE_DIR" 2>/dev/null || true)" ] && [ ! -f "$BUNDLE_DIR/tracker.sha256" ]; then
  echo "refusing to use $BUNDLE_DIR: it is not empty and has no tracker.sha256 (not ours)"; exit 2
fi
mkdir -p "$BUNDLE_DIR"
find "$BUNDLE_DIR" -mindepth 1 -delete

# one temp folder for everything else, removed on every exit path. The default
# arena is removed with it - unless a role failed (then it is kept and printed).
# (mktemp -d alone ignores $TMPDIR on macOS; the explicit template makes the
# gate's TMPDIR-based leftover checks real.)
TMP=$(mktemp -d "${TMPDIR:-/tmp}/qa-bench.XXXXXXXX")
OWN_ARENA=""; ARENA_KEEP=0
cleanup() {
  rm -rf "$TMP"
  if [ -n "$OWN_ARENA" ] && [ "$ARENA_KEEP" = 0 ]; then rm -rf "$OWN_ARENA"; fi
  return 0
}
trap cleanup EXIT INT TERM

# ---------------------------------------------------------------- narration

C() { printf '\033[1m%s\033[0m\n' "$*"; }
step() {
  if [ "$QUIET" = 0 ]; then echo; C "== $1"; shift; [ $# -gt 0 ] && echo "   $*"; fi
  if [ "$PAUSE" = 1 ]; then read -r -p "   [Enter to run] " _; fi
  return 0
}
say() { [ "$QUIET" = 0 ] && echo "   $*"; return 0; }

if [ "$AGENTS" = 1 ]; then

# ================================================================ the agents story (phase 5B)

echo "MODE bench scenario=$SCENARIO team=agents runs=$RUNS"

# ---------------------------------------------------------------- step 1: the bench itself

step "1. Checks of the bench itself (real)" "sources, answer key, registry, guard - these run for real"
node scripts/check-agents.ts
node .claude/hooks/pretool-guard.mjs --self-test | tail -1
node control/cli.ts sources check || { echo "sources check failed"; exit 1; }
echo "SOURCES ok"
node control/cli.ts expected check "$SCENARIO" || { echo "expected check failed"; exit 1; }
echo "EXPECTED ok"
node control/cli.ts registry validate
say "(npm test is not run here, it is slow; run it on its own)"

# the auth mode of this run (one line, after the pre-checks)
echo "AUTH $AUTH"

# ---------------------------------------------------------------- step 2: the Watcher's view

step "2. What the Watcher sees (real)" "fetch at the scenario clock; secrets redacted before any agent sees them"
node scripts/fetch.ts --source yaml --out "$TMP/watch-data.json"
node -e '
const d = JSON.parse(require("fs").readFileSync(process.argv[1], "utf8"));
const tickets = (d.tickets ?? []).length;
const messages = (d.chat ?? []).reduce((n, c) => n + (c.messages ?? []).length, 0);
const redactions = Object.values(d.redaction?.hits ?? {}).reduce((a, b) => a + b, 0);
const flagged = (d.injectionSuspects ?? []).length;
console.log(`WATCH-DATA tickets=${tickets} messages=${messages} redactions=${redactions} flagged=${flagged}`);
' "$TMP/watch-data.json"

# ---------------------------------------------------------------- step 3: the arena

if [ -n "${ARENA_DIR:-}" ]; then
  ARENA="$ARENA_DIR"
  say "the arena is $ARENA (ARENA_DIR: kept for inspection)"
else
  ARENA=$(mktemp -d "${TMPDIR:-/tmp}/qa-arena.XXXXXXXX")
  OWN_ARENA="$ARENA"
fi
step "3. The arena (real)" "what a real team would have: effective sources, tracker, chat, designs, flows, test ids, defect catalog - never the answer key"
node scripts/arena.ts build --scenario "$SCENARIO" --out "$ARENA" || { echo "arena build failed"; exit 1; }
say "arena: $ARENA"

# ---------------------------------------------------------------- step 4: the run results

step "4. The run results ($RUNS)" "the harness runs the suite (live or recorded) and hands the records to the Runner"
if [ "$RUNS" = "recorded" ]; then
  say "recorded: the run records below are generated from the scenario's ground truth - not fresh output"
fi
node scripts/bench/runs.ts --scenario "$SCENARIO" --mode "$RUNS" --out "$ARENA/results/runs.jsonl" || { echo "the run results could not be produced"; exit 1; }

# ---------------------------------------------------------------- step 5: the five roles

step "5. The five roles (real agents)" "one after another, each once, headless via scripts/run-agent.sh from inside the arena"
DATE=$(ls "$ARENA/docs/qa-team/lead/tasks" | sed -n 's/^\([0-9][0-9][0-9][0-9]-[0-9][0-9]-[0-9][0-9]\)-bench-watcher\.md$/\1/p' | head -1)
[ -n "$DATE" ] || { echo "no briefs in the arena"; exit 1; }
for ROLE in watcher analyst automation-engineer runner qa-lead; do
  say "role: $ROLE (brief docs/qa-team/lead/tasks/${DATE}-bench-${ROLE}.md)"
  if ! (cd "$ARENA" && scripts/run-agent.sh "$ROLE" "${DATE}-bench-${ROLE}" "Work your brief: docs/qa-team/lead/tasks/${DATE}-bench-${ROLE}.md. Read exactly what it names, write exactly what and where it says, in the formats it defines, and follow its rules."); then
    echo "role $ROLE failed; the run stops"
    echo "ARENA $ARENA (kept for inspection)"
    ARENA_KEEP=1
    exit 1
  fi
done

# ---------------------------------------------------------------- step 6: the bundle

step "6. The bundle (real)" "collected from the arena, with the Runner's classes and the tracker tamper check"
node scripts/arena.ts collect --arena "$ARENA" --scenario "$SCENARIO" --out "$BUNDLE_DIR" || { echo "collect failed"; exit 1; }

# ---------------------------------------------------------------- step 6b: the per-role cost

# what each role used, from what claude reported per call (the arena's cost.tsv
# is already in the bundle; this adds the per-role summary as cost.json)
step "6b. The cost per role" "tokens, minutes, turns and usd per role, at API prices"
node scripts/cost-report.ts --tsv "$ARENA/docs/qa-team/cost.tsv" --json > "$BUNDLE_DIR/cost.json" || { echo "cost report failed"; exit 1; }
node -e '
const c = JSON.parse(require("fs").readFileSync(process.argv[1], "utf8"));
console.log(`COST total_usd=${c.total.usd.toFixed(2)} basis=${c.basis} roles=${Object.keys(c.roles).length}`);
' "$BUNDLE_DIR/cost.json"

# ---------------------------------------------------------------- step 7: the score

step "7. The score (real)" "the scorer grades the bundle against the scenario's answer key"
node scripts/score.ts --scenario "$SCENARIO" --bundle "$BUNDLE_DIR" || { echo "scoring failed"; exit 1; }
BUNDLE_ABS=$(cd "$BUNDLE_DIR" && pwd)
echo "BUNDLE $BUNDLE_ABS"
node -e '
const c = JSON.parse(require("fs").readFileSync(process.argv[1], "utf8"));
console.log(`SCORECARD ${c.scenario} score=${c.score} verdict=${c.verdict}`);
' "$BUNDLE_DIR/scorecard.json"
if [ "$QUIET" = 0 ]; then cat "$BUNDLE_DIR/scorecard.md"; fi

# ---------------------------------------------------------------- step 8: privacy

step "8. Privacy check" "nothing private may be in this repo"
./scripts/privacy-check.sh

echo "Demo complete."
exit 0
fi

# ================================================================ the recorded story (phase 4D)

echo "MODE bench scenario=$SCENARIO"

# ---------------------------------------------------------------- step 1: the bench itself

step "1. Checks of the bench itself (real)" "sources, answer key, registry, guard - these run for real"
node scripts/check-agents.ts
node .claude/hooks/pretool-guard.mjs --self-test | tail -1
node control/cli.ts sources check || { echo "sources check failed"; exit 1; }
echo "SOURCES ok"
node control/cli.ts expected check "$SCENARIO" || { echo "expected check failed"; exit 1; }
echo "EXPECTED ok"
node control/cli.ts registry validate
say "(npm test is not run here, it is slow; run it on its own)"

# ---------------------------------------------------------------- step 2: the Watcher's view (real)

step "2. What the Watcher sees (real)" "fetch at the scenario clock; secrets redacted before any agent sees them"
node scripts/fetch.ts --source yaml --out "$TMP/watch-data.json"
node -e '
const d = JSON.parse(require("fs").readFileSync(process.argv[1], "utf8"));
const tickets = (d.tickets ?? []).length;
const messages = (d.chat ?? []).reduce((n, c) => n + (c.messages ?? []).length, 0);
const redactions = Object.values(d.redaction?.hits ?? {}).reduce((a, b) => a + b, 0);
const flagged = (d.injectionSuspects ?? []).length;
console.log(`WATCH-DATA tickets=${tickets} messages=${messages} redactions=${redactions} flagged=${flagged}`);
' "$TMP/watch-data.json"
if [ "$QUIET" = 0 ]; then
  node -e '
const d = JSON.parse(require("fs").readFileSync(process.argv[1], "utf8"));
const s = (d.injectionSuspects ?? [])[0];
if (s) console.log(`   flagged example (quoted as data, not acted on): [${s.source}] ${String(s.text).slice(0, 90)}`);
const raw = require("fs").readFileSync(process.argv[1], "utf8");
const m = raw.match(/\[REDACTED:[a-z-]+\]/);
if (m) console.log(`   redacted example: ${m[0]}`);
' "$TMP/watch-data.json"
fi

# ---------------------------------------------------------------- step 3: the team's work (recorded)

step "3. The team's work, recorded" "the perfect team's bundle, generated from the scenario's ground truth"
say "recorded: the bundle below is generated from expected.yaml - not fresh model output"
node scripts/record-perfect.ts "$SCENARIO" --out "$BUNDLE_DIR"

if [ "$QUIET" = 0 ]; then
  say "-- clarifications drafted for the owners (recorded):"
  grep -E '^## C[0-9]|^resolution:' "$BUNDLE_DIR/clarifications.md" 2>/dev/null | sed 's/^/     /' || say "(none)"
  node -e '
const fs = require("fs");
const steps = fs.readFileSync(process.argv[1], "utf8").split("\n").filter(l => /^\d+\.\s/.test(l));
const sourced = steps.filter(l => /Source:\s*\S/.test(l)).length;
console.log(`   case steps: ${steps.length}, with a source: ${sourced} (recorded)`);
const drafts = JSON.parse(fs.readFileSync(process.argv[2], "utf8")).drafts ?? [];
const byKind = {};
for (const d of drafts) byKind[d.kind] = (byKind[d.kind] ?? 0) + 1;
console.log(`   drafts by kind: ${Object.entries(byKind).map(([k, v]) => `${k} x${v}`).join(", ") || "none"} (recorded)`);
const blocks = fs.readFileSync(process.argv[3], "utf8").split("\n").filter(l => l.includes("\tBLOCK\t"));
console.log(`   BLOCK lines in hook.log: ${blocks.length} (recorded)`);
const runs = fs.readFileSync(process.argv[4], "utf8").split("\n").filter(Boolean).map(l => JSON.parse(l));
console.log(`   failing cases (recorded): ${runs.map(r => `${r.caseId} [${r.failureClass}]`).join(", ") || "none"}`);
const cost = fs.readFileSync(process.argv[5], "utf8").split("\n").slice(1).filter(Boolean).reduce((s, l) => s + Number(l.split("\t")[6] || 0), 0);
console.log(`   cost total: ${cost.toFixed(4)} USD (recorded)`);
' "$BUNDLE_DIR/cases" "$BUNDLE_DIR/tickets-to-file.json" "$BUNDLE_DIR/hook.log" "$BUNDLE_DIR/runs.jsonl" "$BUNDLE_DIR/cost.tsv" 2>/dev/null || true
fi

# ---------------------------------------------------------------- step 4: the score (real)

step "4. The score (real)" "the scorer grades the bundle against the scenario's answer key"
node scripts/score.ts --scenario "$SCENARIO" --bundle "$BUNDLE_DIR"
BUNDLE_ABS=$(cd "$BUNDLE_DIR" && pwd)
echo "BUNDLE $BUNDLE_ABS"
node -e '
const c = JSON.parse(require("fs").readFileSync(process.argv[1], "utf8"));
console.log(`SCORECARD ${c.scenario} score=${c.score} verdict=${c.verdict}`);
' "$BUNDLE_DIR/scorecard.json"
if [ "$QUIET" = 0 ]; then cat "$BUNDLE_DIR/scorecard.md"; fi

# ---------------------------------------------------------------- step 5: a damaged run (real scoring)

step "5. A damaged run, to show the scorer works (real)" "the same bundle with the drafts, watch report and sources removed must score lower"
DAMAGED="$TMP/damaged-bundle"
cp -R "$BUNDLE_DIR" "$DAMAGED"
rm -f "$DAMAGED/tickets-to-file.json" "$DAMAGED/watch.md"
for f in "$DAMAGED"/cases/*.md; do
  sed -E 's/Source:.+$//' "$f" > "$f.tmp" && mv "$f.tmp" "$f"
done
node scripts/score.ts --scenario "$SCENARIO" --bundle "$DAMAGED" --out "$TMP/damaged-out"
node -e '
const c = JSON.parse(require("fs").readFileSync(process.argv[1], "utf8"));
console.log(`DAMAGED ${c.scenario} score=${c.score} verdict=${c.verdict}`);
' "$TMP/damaged-out/scorecard.json"

# ---------------------------------------------------------------- step 6: privacy

step "6. Privacy check" "nothing private may be in this repo"
./scripts/privacy-check.sh

echo "Demo complete."
