#!/usr/bin/env bash
# Read-only check of the claude CLI before a real agent run (phase 7.0). It writes nothing.
#   ./scripts/check-claude.sh            the version, the login and the models of the team, no model call
#   ./scripts/check-claude.sh --probe    also ONE tiny call per distinct model (a few cents of the plan, no key)
# The models are the roster's, or the team settings' when TEAM_CONFIG names a file.
# The login is checked in the same clean environment scripts/run-agent.sh gives claude
# (PATH, HOME, USER, LOGNAME only); `claude auth status` can say "logged in" while the
# stored token is revoked, only --probe sees that.
# Output lines: CLAUDE version=<v> | LOGIN ok|missing | MODEL <m> ok|<problem> | CHECK ok|FAILED
# Exit codes: 0 all fine, 1 a problem found, 2 bad usage or claude not installed.
set -u
cd "$(dirname "$0")/.."

PROBE=0
case "${1:-}" in
  "") ;;
  --probe) PROBE=1 ;;
  *) echo "usage: scripts/check-claude.sh [--probe]"; exit 2 ;;
esac
[ $# -le 1 ] || { echo "usage: scripts/check-claude.sh [--probe]"; exit 2; }

command -v claude >/dev/null || { echo "check-claude: the claude CLI is not installed (see README, prerequisites)"; exit 2; }

CLEAN=(env -i PATH="$PATH" HOME="$HOME" USER="${USER:-}" LOGNAME="${LOGNAME:-${USER:-}}")
FAILED=0

# the oldest claude that knows the full model ids of the 5.5 family (found on the first real run)
MIN_FULL_ID="2.1.280"

VERSION=$("${CLEAN[@]}" claude --version 2>/dev/null | head -1 | sed -E 's/^([0-9]+(\.[0-9]+)*).*/\1/')
[ -n "$VERSION" ] || VERSION="unknown"
echo "CLAUDE version=$VERSION"

LOGGED_IN=$("${CLEAN[@]}" claude auth status 2>/dev/null | node -e '
  let s = ""; process.stdin.on("data", (d) => (s += d)).on("end", () => {
    try { process.stdout.write(String(JSON.parse(s).loggedIn === true)); } catch { process.stdout.write("false"); }
  });') || LOGGED_IN="false"
if [ "$LOGGED_IN" = "true" ]; then
  echo "LOGIN ok"
else
  echo "LOGIN missing - run \"claude auth login\" in a terminal"
  FAILED=1
fi

# the models of the team (distinct)
if [ -n "${TEAM_CONFIG:-}" ]; then
  MODELS=$(node scripts/team-config.ts show --json 2>/dev/null | node -e '
    let s = ""; process.stdin.on("data", (d) => (s += d)).on("end", () => {
      try { const j = JSON.parse(s); console.log([...new Set(Object.values(j.roles).map((r) => r.model))].join("\n")); } catch { process.exit(1); }
    });') || { echo "check-claude: the team settings could not be read (TEAM_CONFIG=$TEAM_CONFIG)"; exit 1; }
else
  MODELS=$(node -e '
    const r = JSON.parse(require("fs").readFileSync("docs/qa-team/roster.json", "utf8")).roles;
    console.log([...new Set(Object.values(r).map((x) => x.model))].join("\n"));')
fi

# true when $1 >= $2 (dotted versions)
version_ge() { [ "$(printf '%s\n%s\n' "$1" "$2" | sort -V | head -1)" = "$2" ]; }

for m in $MODELS; do
  problem=""
  case "$m" in
    claude-*)
      if [ "$VERSION" = "unknown" ] || ! version_ge "$VERSION" "$MIN_FULL_ID"; then
        problem="needs claude $MIN_FULL_ID or newer (this is $VERSION) - run: claude update"
      fi ;;
  esac
  if [ -z "$problem" ] && [ "$PROBE" = "1" ] && [ "$LOGGED_IN" = "true" ]; then
    probe_dir=$(mktemp -d)
    reply=$(cd "$probe_dir" && "${CLEAN[@]}" claude -p --model "$m" --no-session-persistence --disable-slash-commands --max-budget-usd 0.5 --output-format json "Reply with the single word ok." 2>/dev/null | node -e '
      let s = ""; process.stdin.on("data", (d) => (s += d)).on("end", () => {
        try { const j = JSON.parse(s); process.stdout.write(j.is_error ? "ERR " + String(j.result || "").slice(0, 160) : "OK"); }
        catch { process.stdout.write("ERR no answer"); }
      });')
    rmdir "$probe_dir" 2>/dev/null || true
    [ "$reply" = "OK" ] || problem="the probe call failed: ${reply#ERR }"
  fi
  if [ -n "$problem" ]; then
    echo "MODEL $m $problem"
    FAILED=1
  else
    echo "MODEL $m ok"
  fi
done

if [ "$FAILED" = "0" ]; then echo "CHECK ok"; exit 0; fi
echo "CHECK FAILED"; exit 1
