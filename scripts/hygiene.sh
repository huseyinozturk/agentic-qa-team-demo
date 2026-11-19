#!/usr/bin/env bash
# Hygiene check for the end of every piece of work: nothing of ours is left running, listening or lying around.
#   ./scripts/hygiene.sh            report only (exit 1 when something is left behind)
#   ./scripts/hygiene.sh clean      the OWNER's cleanup: delete our temp folders older than 10 minutes
#                                   (never touches processes; it prints what to stop)
# "Ours" = a process started from this repository, the demo ports below, and temp folders with the
# prefixes our tests create. Anything else on the machine is not looked at.
set -u
cd "$(dirname "$0")/.."
ROOT=$(pwd)
TMP="${TMPDIR:-/tmp}"; TMP="${TMP%/}"
PORTS="4010 4021 4022 4023 5173 8081"
PREFIXES="gate be-checkout be-cors be-mobflags be-ship be-sync be-test be-webflags control-test ctl-reload eff expected-check expected-test mobile-runner-test sc score-test sources-test src-bad stack-test state web-runner-test web-test"
AGE_MIN=10
left=0

if [ "${1:-check}" = "clean" ]; then
  for p in $PREFIXES; do
    find "$TMP" -mindepth 1 -maxdepth 1 -type d -name "${p}-*" -mmin +"$AGE_MIN" -exec rm -rf {} + 2>/dev/null
  done
  echo "removed our temp folders older than ${AGE_MIN} minutes from $TMP"
fi

echo "== processes started from this repository"
procs=$(ps -axo pid=,etime=,command= | grep -F "$ROOT" | grep -v -E "hygiene\.sh|grep -F" | grep -E "node|npx|npm|vite|expo|metro|playwright|maestro" | awk '{printf "%s %s ", $1, $2; n=split($3,a,"/"); printf "%s", a[n]; for(i=4;i<=NF && i<=5;i++){m=split($i,b,"/"); printf " %s", b[m]}; printf "\n"}')
if [ -n "$procs" ]; then echo "$procs"; left=1; echo "   stop them: kill <pid>"; else echo "none"; fi

echo "== demo ports still listening ($PORTS)"
any=0
for p in $PORTS; do
  o=$(lsof -nP -iTCP:"$p" -sTCP:LISTEN 2>/dev/null | tail -n +2 | awk '{print $1" pid "$2}' | head -1)
  if [ -n "$o" ]; then echo "port $p: $o"; any=1; fi
done
[ $any -eq 0 ] && echo "none" || left=1

echo "== temp folders of ours older than ${AGE_MIN} minutes in $TMP"
n=0; size=0
for p in $PREFIXES; do
  c=$(find "$TMP" -mindepth 1 -maxdepth 1 -type d -name "${p}-*" -mmin +"$AGE_MIN" 2>/dev/null | wc -l | tr -d ' ')
  n=$((n + c))
done
if [ "$n" -gt 0 ]; then echo "$n folders (run: ./scripts/hygiene.sh clean)"; left=1; else echo "none"; fi

echo "== generated folders in the repository (fine to keep; remove when not needed)"
for d in mobile/ios mobile/android .mock-state; do [ -d "$d" ] && echo "  $d ($(du -sh "$d" | cut -f1))"; done

echo "== booted iOS simulators"
sim=$(xcrun simctl list devices booted 2>/dev/null | grep -c Booted)
if [ "${sim:-0}" -gt 0 ]; then echo "$sim booted (xcrun simctl shutdown all)"; else echo "none"; fi

[ $left -eq 0 ] && echo "HYGIENE: clean" || { echo "HYGIENE: leftovers (see above)"; exit 1; }
