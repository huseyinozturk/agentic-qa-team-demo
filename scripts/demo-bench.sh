#!/usr/bin/env bash
# The bench story: the QA team's demo plays on the TokenMart test bench.
#   ./scripts/demo-bench.sh --scenario <name>   the recorded perfect team, scored against expected.yaml
#   ./scripts/demo-bench.sh --quiet            hide headings and narration (never the contract lines)
#   ./scripts/demo-bench.sh --pause            wait for Enter between steps (for presenting)
#   ./scripts/demo-bench.sh --agents           REFUSED for now (real agents on the bench are a later step)
# The story must not change any tracked file: everything it writes goes to
# $BUNDLE_DIR (default results/bundle) and one temp folder removed on exit.
set -euo pipefail
cd "$(dirname "$0")/.."

# ---------------------------------------------------------------- options

SCENARIO=""; QUIET=0; PAUSE=0
# --agents is refused at once, first option checked, before anything else
for a in "$@"; do
  if [ "$a" = "--agents" ]; then
    echo "Real agents on the bench are not part of this demo yet; use ./scripts/demo.sh --classic --agents for the classic story (or without a scenario applied)."
    exit 2
  fi
done
for a in "$@"; do
  case "$a" in
    --quiet) QUIET=1 ;;
    --pause) PAUSE=1 ;;
    --scenario) PREV_SCENARIO=1 ;;
    *) if [ "${PREV_SCENARIO:-0}" = 1 ]; then PREV_SCENARIO=0; else echo "unknown option $a"; exit 2; fi ;;
  esac
done
# read --scenario <name> pairs in order
ARGS=("$@")
for ((i=0; i<${#ARGS[@]}; i++)); do
  if [ "${ARGS[$i]}" = "--scenario" ]; then SCENARIO="${ARGS[$((i+1))]:-}"; fi
done

BUNDLE_DIR="${BUNDLE_DIR:-results/bundle}"

# --agents must be refused at once, before anything else (matched above; kept as a guard)
# (the option check above exits before this point)

node -e 'const [a,b]=process.versions.node.split(".").map(Number); process.exit(a>22||(a===22&&b>=18)?0:1)' \
  || { echo "Node 22.18 or newer is required (found $(node -v))."; exit 2; }

# ---------------------------------------------------------------- which scenario

apply_scenario() {  # apply and echo the name
  node control/cli.ts scenario apply "$1" >/dev/null && echo "$1"
}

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

# the scenario must have an answer key (SCENARIOS_DIR honoured)
SCEN_DIR=$(node -e 'const p=require("path");process.stdout.write(p.resolve(process.env.SCENARIOS_DIR||"scenarios"))')
if [ ! -f "$SCEN_DIR/$SCENARIO/expected.yaml" ]; then
  echo "no answer key: scenarios/$SCENARIO/expected.yaml does not exist (this scenario has no ground truth to score against)"; exit 2
fi

# ---------------------------------------------------------------- work places

# the bundle folder: refuse a non-empty folder that is not ours; else empty it
if [ -d "$BUNDLE_DIR" ] && [ -n "$(ls -A "$BUNDLE_DIR" 2>/dev/null || true)" ] && [ ! -f "$BUNDLE_DIR/tracker.sha256" ]; then
  echo "refusing to use $BUNDLE_DIR: it is not empty and has no tracker.sha256 (not ours)"; exit 2
fi
mkdir -p "$BUNDLE_DIR"
find "$BUNDLE_DIR" -mindepth 1 -delete

# one temp folder for everything else, removed on every exit path
TMP=$(mktemp -d)
trap 'rm -rf "$TMP"' EXIT INT TERM

# ---------------------------------------------------------------- narration

C() { printf '\033[1m%s\033[0m\n' "$*"; }
step() {
  if [ "$QUIET" = 0 ]; then echo; C "== $1"; shift; [ $# -gt 0 ] && echo "   $*"; fi
  if [ "$PAUSE" = 1 ]; then read -r -p "   [Enter to run] " _; fi
  return 0
}
say() { [ "$QUIET" = 0 ] && echo "   $*"; return 0; }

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
