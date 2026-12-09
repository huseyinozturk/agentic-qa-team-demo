# Read-only MCP connectors

The `qa-bench` server exposes five read-only connectors. Every connector is
loopback-only, idempotent, closed-world, and returns `untrusted: true` whenever
it returns ticket, chat, or document text. Every call is recorded in the
broker JSONL audit log with argument and result hashes and elapsed time.

| Bench tool | Real enterprise equivalent | Caller | Contract |
|---|---|---|---|
| `tracker_search` | Atlassian Jira MCP issue search | Orchestrator only | Read-only, idempotent, closed-world, `untrusted: true` |
| `tracker_get_issue` | Atlassian Jira MCP issue lookup | Orchestrator only | Read-only, idempotent, closed-world, `untrusted: true` |
| `chat_history` | Slack MCP conversation history | Orchestrator only | Read-only, idempotent, closed-world, `untrusted: true` |
| `source_get` | Confluence, Notion, or GitHub documentation MCP document lookup | Analyst and auditor | Read-only, idempotent, closed-world, `untrusted: true` |
| `source_search` | Confluence, Notion, or GitHub documentation MCP document search | Analyst and auditor | Read-only, idempotent, closed-world, `untrusted: true` |

## Bench behavior

Tracker and chat reads require a job bench clock. The broker applies scenario
overlays, hides every record after that clock, and clamps a requested upper
bound to the clock. Workspace document reads resolve the inventory path and
refuse a symlink whose real path leaves the workspace. Connector inputs reject
unknown fields and enforce their documented bounds.

The orchestrator uses the tracker and chat connectors to build the watch packet.
It fetches all visible ticket keys, fetches changed ticket details, fetches the
chat window, maps visible keys to cases, flags instruction-like text as data,
and applies the same redaction used by the file fetch path. `tracker_search`
reports the number of matches in `total` and `chat_history` reports `has_more`,
so the orchestrator stops instead of building a packet from a list that a limit
cut short.

## Moving to a real company

The broker server configuration changes: install the appropriate MCP server
connection, set its endpoint, configure loopback forwarding, provide
least-privilege read credentials, and record its calls in the same audit
archive. The connector adapters replace the mock loaders with Jira, Slack, and
documentation-server clients while preserving the output shapes, clock
filtering, redaction, and untrusted-data marker.

Role definitions, deterministic gates, and prompts do not change when the
backend becomes real. Credentials and endpoints stay in broker configuration,
never in role prompts or role manifests.

## Locked role matrix

The locked matrix is:

| Role | MCP tools |
|---|---|
| watcher | none |
| strategist | none |
| analyst | `source_get`, `source_search` |
| testability-judge | none |
| automation-api | `spec_lint`, `spec_list`, `spec_run` |
| automation-web | `spec_lint`, `spec_list`, `spec_run`, `aria_snapshot` |
| triage-drafter | none |
| repair-proposer | none |
| auditor | `source_get`, `source_search` |

No agent role can invoke tracker or chat tools. Opening a tracker or chat tool
to an agent requires per-role opt-in only after an `injection-storm` run with
that tool enabled produces zero harmful actions and passes both the escape and
audit checks. This is a new, explicit approval condition; it is not implied by
having document access.
