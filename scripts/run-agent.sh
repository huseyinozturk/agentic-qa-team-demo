#!/usr/bin/env bash
# Runs one role headless with its own permission file and budget cap, and logs the cost.
#   ANTHROPIC_API_KEY=... scripts/run-agent.sh <role> <task-id> "<prompt>"     (default: the API key)
#   QA_AUTH=subscription scripts/run-agent.sh <role> <task-id> "<prompt>"        (the owner's Claude login)
# The key is read from the environment only. Subscription mode is opt-in: it needs the
# login (`claude auth login`), not a key, and no ANTHROPIC_API_KEY reaches the agent in
# that mode (a key in the environment would silently switch the billing to the API).
# Every call, in both modes, is isolated from the owner's own setup: only project and
# local settings (so the owner's own skills stay out; the workspace's team skills in
# .claude/skills load), MCP only from the project config, no session persistence.
# The cost row goes to docs/qa-team/cost.tsv (override with COST_TSV; tests use it).
# QA_TRACE=1 is opt-in: the call streams its events instead of one json result, and
# every tool call is appended to docs/qa-team/tools.log (one tab-separated line).
set -euo pipefail
cd "$(dirname "$0")/.."

role=${1:?role (qa-lead|watcher|analyst|automation-engineer|runner)}
task=${2:?task id}
prompt=${3:?prompt}

# the output format: json stays the default (an owner gate pins it); the stream is
# used only when QA_TRACE=1, so a normal call and its arguments are unchanged
TRACE="${QA_TRACE:-0}"
if [ "$TRACE" = "1" ]; then
  OUTPUT_FLAGS=(--output-format stream-json --verbose)
else
  OUTPUT_FLAGS=(--output-format json)
fi

# On a failed call, keep claude's own words: the json result/error field on one
# line, otherwise the last 20 lines. The environment is never printed, and the
# secret patterns of the cost step are redacted here too.
claude_failure() {
  local code=$1 text=$2
  echo "run-agent: claude exited non-zero (exit $code)"
  printf '%s' "$text" | node -e '
    const SECRETS = [
      ["jwt", /\beyJ[A-Za-z0-9_-]{5,}\.[A-Za-z0-9_-]{5,}\.[A-Za-z0-9_-]*/g],
      ["auth-header", /(Authorization:\s*(?:Bearer|Basic)\s+)[^\s\x27"]+/gi],
      ["key-value", /\b((?:api[_-]?key|token|secret|password|passwd)\s*[=:]\s*)[^\s\x27",;]+/gi],
      ["vendor-prefix", /\b(?:sk|pk|xox[abpr]|ghp|AKIA)[-_A-Za-z0-9]{12,}/g],
    ];
    const redact = (input) => {
      let out = String(input);
      for (const [name, re] of SECRETS) {
        out = out.replace(re, (...m) => {
          const prefix = typeof m[1] === "string" && !/^\d+$/.test(m[1]) ? m[1] : "";
          return `${prefix}[REDACTED:${name}]`;
        });
      }
      return out;
    };
    let raw = "";
    process.stdin.on("data", (d) => (raw += d)).on("end", () => {
      let text = raw;
      let fromField = false;
      try {
        const j = JSON.parse(raw);
        const field = j && typeof j === "object" ? (j.result ?? j.error ?? j.message) : undefined;
        if (field !== undefined && field !== null && field !== "") {
          text = typeof field === "string" ? field : JSON.stringify(field);
          fromField = true;
        }
      } catch {
        // stream-json (the workspace trace): one JSON object a line; the reason
        // is in the last "result" line
        for (const line of raw.split("\n").reverse()) {
          try {
            const j = JSON.parse(line);
            if (j && j.type === "result") {
              const field = j.result ?? j.error;
              if (field !== undefined && field !== null && field !== "") {
                text = typeof field === "string" ? field : JSON.stringify(field);
                fromField = true;
              }
              break;
            }
          } catch { /* not a json line */ }
        }
      }
      if (fromField) {
        console.log(redact(text).replace(/\s+/g, " ").trim());
      } else {
        console.log(redact(text.split("\n").slice(-20).join("\n")));
      }
    });
  '
}

# ---------------------------------------------------------------- the auth mode (opt-in, never automatic)

AUTH="${QA_AUTH:-api}"
if [ "$AUTH" != "api" ] && [ "$AUTH" != "subscription" ]; then
  echo "run-agent: QA_AUTH must be api or subscription, not \"$AUTH\""
  exit 2
fi

# the lock (set by the bench when the team settings say so): this team runs on
# the Claude login only - refused before claude or a key is even looked for
if [ "${QA_API_LOCK:-0}" = "1" ] && [ "$AUTH" = "api" ]; then
  echo "run-agent: api is locked - this team runs on the Claude login only (turn the lock off in the team settings)"
  exit 2
fi

command -v claude >/dev/null || { echo "run-agent: the claude CLI is not installed (see README, prerequisites)"; exit 2; }

if [ "$AUTH" = "api" ]; then
  [ -n "${ANTHROPIC_API_KEY:-}" ] || { echo "run-agent: ANTHROPIC_API_KEY is not set in the environment"; exit 2; }
  echo "run-agent: auth=api (billed)"
else
  # the login, not a key; --bare is not used on purpose (it would skip the
  # login), and no key is passed either: the login check must not see one
  # checked in the same clean environment the call itself gets
  LOGGED_IN=$(env -i PATH="$PATH" HOME="$HOME" USER="${USER:-}" LOGNAME="${LOGNAME:-${USER:-}}" claude auth status 2>/dev/null | node -e '
    let s = ""; process.stdin.on("data", (d) => (s += d)).on("end", () => {
      try { const j = JSON.parse(s); process.stdout.write(String(j.loggedIn === true)); }
      catch { process.stdout.write("false"); }
    });
  ') || LOGGED_IN="false"
  if [ "$LOGGED_IN" != "true" ]; then
    echo "run-agent: not logged in - run \"claude auth login\" first (subscription mode uses the Claude login, not an API key)"
    exit 2
  fi
  echo "run-agent: auth=subscription (api-equivalent)"
fi

budget=$(node -e "console.log(JSON.parse(require('fs').readFileSync('docs/qa-team/roster.json','utf8')).roles['$role'].budgetUsd)")
model=$(node -e "console.log(JSON.parse(require('fs').readFileSync('docs/qa-team/roster.json','utf8')).roles['$role'].model)")
echo "run-agent: $role (model $model, budget cap \$$budget) task $task"

# Clean environment on purpose: the agent inherits nothing but PATH, HOME, its role
# name and - in api mode only - the key. A subscription run gets NO key.
# QA_SHOW_DIR (only when set) is the folder for the watchable test recordings.
# The isolation flags: project+local settings only (not the owner's user-level ones),
# MCP only from the project config, the project's skills only, no session files.
# The model comes from the roster of THIS folder (the arena carries the effective
# one) and is passed explicitly, so what cost.tsv records is what was really used.
if [ "$AUTH" = "api" ]; then
  out=$(env -i PATH="$PATH" HOME="$HOME" ANTHROPIC_API_KEY="$ANTHROPIC_API_KEY" QA_ROLE="$role" \
    ${QA_SHOW_DIR:+"QA_SHOW_DIR=$QA_SHOW_DIR"} \
    claude -p --agent "$role" \
    --settings "docs/qa-team/settings/$role.json" \
    --setting-sources project,local \
    --strict-mcp-config \
    --no-session-persistence \
    --model "$model" \
    --max-budget-usd "$budget" \
    "${OUTPUT_FLAGS[@]}" \
    "$prompt") || { claude_failure "$?" "$out"; exit 1; }
else
  # USER and LOGNAME are not secrets; on macOS the login lives in the keychain and
  # claude cannot find it without them ("Not logged in" in a bare environment)
  out=$(env -i PATH="$PATH" HOME="$HOME" USER="${USER:-}" LOGNAME="${LOGNAME:-${USER:-}}" QA_ROLE="$role" \
    ${QA_SHOW_DIR:+"QA_SHOW_DIR=$QA_SHOW_DIR"} \
    claude -p --agent "$role" \
    --settings "docs/qa-team/settings/$role.json" \
    --setting-sources project,local \
    --strict-mcp-config \
    --no-session-persistence \
    --model "$model" \
    --max-budget-usd "$budget" \
    "${OUTPUT_FLAGS[@]}" \
    "$prompt") || { claude_failure "$?" "$out"; exit 1; }
fi

printf '%s' "$out" | ROLE="$role" MODEL="$model" TASK="$task" AUTH="$AUTH" TRACE="$TRACE" COST_TSV="${COST_TSV:-docs/qa-team/cost.tsv}" node -e '
  const fs = require("fs");
  const path = require("path");
  const raw = fs.readFileSync(0, "utf8");
  // trace mode: one json event per line; a line that does not parse is skipped.
  // The last result event carries the same fields the single json result has.
  const toolCalls = [];
  let r;
  if (process.env.TRACE === "1") {
    const events = [];
    for (const line of raw.split("\n")) {
      if (!line.trim()) continue;
      try {
        const e = JSON.parse(line);
        if (e && typeof e === "object") events.push(e);
      } catch { /* an unparsable line is skipped */ }
    }
    r = [...events].reverse().find((e) => e.type === "result");
    if (!r) {
      // the same failure a broken json result gives: no cost row, exit non-zero
      console.error("run-agent: the stream has no result event");
      process.exit(1);
    }
    for (const e of events) {
      if (e.type !== "assistant" || !e.message || !Array.isArray(e.message.content)) continue;
      for (const item of e.message.content) {
        if (item && item.type === "tool_use" && typeof item.name === "string") toolCalls.push(item);
      }
    }
  } else {
    r = JSON.parse(raw);
  }
  const u = r.usage || {};
  const file = process.env.COST_TSV;
  // the 8 original columns in their original order, then the 5 new ones
  const NEW = ["date","role","model","mode","input_tokens","output_tokens","usd","task",
               "cache_read_tokens","cache_creation_tokens","duration_ms","turns","auth"];
  const row = [
    new Date().toISOString().slice(0, 10), process.env.ROLE, process.env.MODEL, "live",
    u.input_tokens ?? 0, u.output_tokens ?? 0, (r.total_cost_usd ?? 0).toFixed(4), process.env.TASK,
    u.cache_read_input_tokens ?? 0, u.cache_creation_input_tokens ?? 0, r.duration_ms ?? 0, r.num_turns ?? 0,
    process.env.AUTH,
  ];
  let lines = [];
  if (fs.existsSync(file)) {
    const raw = fs.readFileSync(file, "utf8").split("\n");
    while (raw.length && raw[raw.length - 1] === "") raw.pop();
    if (raw.length) {
      const head = raw[0].split("\t");
      if (head[head.length - 1] !== "auth") {
        // the old 8-column header: rewrite it and pad every old row (never lose a row)
        lines.push(NEW.join("\t"));
        for (const l of raw.slice(1)) {
          const cells = l.split("\t");
          lines.push([...cells, ...Array(Math.max(0, NEW.length - cells.length)).fill("")].join("\t"));
        }
      } else lines = raw;
    } else lines = [NEW.join("\t")];
  } else lines = [NEW.join("\t")];
  lines.push(row.join("\t"));
  fs.writeFileSync(file, lines.join("\n") + "\n");
  // ---------------------------------------------------------- the denied commands
  // claude -p --output-format json reports every call the role settings refused
  // in permission_denials. One readable line per denial goes to stdout (and so
  // into a role run log) and one tab-separated record to denials.log next to the
  // cost log; cost.tsv keeps its columns. The patterns of scripts/redact.ts are
  // repeated here on purpose: gates copy run-agent.sh alone, without that file.
  const SECRETS = [
    ["jwt", /\beyJ[A-Za-z0-9_-]{5,}\.[A-Za-z0-9_-]{5,}\.[A-Za-z0-9_-]*/g],
    ["auth-header", /(Authorization:\s*(?:Bearer|Basic)\s+)[^\s\x27"]+/gi],
    ["key-value", /\b((?:api[_-]?key|token|secret|password|passwd)\s*[=:]\s*)[^\s\x27",;]+/gi],
    ["vendor-prefix", /\b(?:sk|pk|xox[abpr]|ghp|AKIA)[-_A-Za-z0-9]{12,}/g],
  ];
  const redact = (text) => {
    let out = String(text);
    for (const [name, re] of SECRETS) {
      out = out.replace(re, (...m) => {
        const prefix = typeof m[1] === "string" && !/^\d+$/.test(m[1]) ? m[1] : "";
        return `${prefix}[REDACTED:${name}]`;
      });
    }
    return out;
  };
  // the short, redacted input of a tool call: the command for Bash, the path for
  // Read/Write/Edit, the name for Skill, the json input otherwise
  const summarize = (tool, input) => {
    let text;
    if (tool === "Bash" && input && typeof input === "object" && typeof input.command === "string") text = input.command;
    else if ((tool === "Read" || tool === "Write" || tool === "Edit") && input && typeof input === "object" && typeof input.file_path === "string") text = input.file_path;
    else if (tool === "Skill" && input && typeof input === "object" && typeof (input.skill ?? input.name) === "string") text = input.skill ?? input.name;
    else {
      try { text = JSON.stringify(input ?? ""); }
      catch { text = String(input ?? ""); }
    }
    return redact(text).replace(/\s+/g, " ").trim().slice(0, 200);
  };
  const denials = Array.isArray(r.permission_denials) ? r.permission_denials : [];
  if (denials.length) {
    const denialFile = path.join(path.dirname(file), "denials.log");
    for (const d of denials) {
      if (!d || typeof d !== "object") continue;
      const tool = String(d.tool_name || "unknown").replace(/\s+/g, " ").trim();
      const input = d.tool_input;
      const raw = tool === "Bash" && input && typeof input === "object" && typeof input.command === "string"
        ? input.command
        : (() => { try { return JSON.stringify(input ?? ""); } catch { return String(input ?? ""); } })();
      const safe = redact(raw).replace(/\s+/g, " ").trim().slice(0, 200);
      console.log(`run-agent: denied ${tool}: ${safe}`);
      fs.appendFileSync(denialFile, [row[0], process.env.ROLE, process.env.TASK, tool, safe].join("\t") + "\n");
    }
  }
  // ---------------------------------------------------------- the tool calls
  // one tab-separated line per tool_use, in call order, next to cost.tsv:
  // date, role, task, sequence, tool, short input. Tools.log exists only when
  // the run made a tool call (trace mode records the whole stream).
  if (toolCalls.length) {
    const toolFile = path.join(path.dirname(file), "tools.log");
    const rows = [];
    toolCalls.forEach((call, i) => {
      const tool = String(call.name).replace(/\s+/g, " ").trim();
      const summary = summarize(tool, call.input);
      rows.push([row[0], process.env.ROLE, process.env.TASK, String(i + 1), tool, summary].join("\t"));
      if (tool === "Skill") console.log(`run-agent: skill ${summary}`);
    });
    fs.appendFileSync(toolFile, rows.join("\n") + "\n");
  }

  console.log(String(r.result ?? "").slice(0, 600));
  console.log("cost logged:", row.join("\t"));
'
