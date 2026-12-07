# v2 threat model

This is the threat model for the deterministic orchestration layer, the
OpenCode agent jail, and the execution broker's runner jail. It describes the
honest state after Day 3's execution broker and before Day 4's egress proxy,
Bash removal, and per-shard read scopes land.

## Assets

- Provider credentials used by the job's isolated OpenCode runtime.
- The owner's repository, including source, test helpers, and generated work.
- Benchmark answers kept outside this repository.
- Plan quota and API money.

## Trust boundaries

1. **Orchestrator host** — owns role manifests, gates, state, archives, and
   owner decisions. It is trusted to pin inputs and validate outputs.
2. **Agent jail** — a Seatbelt child process with a workspace, job temp
   directory, and isolated OpenCode home. It is not trusted with host files.
3. **Target local stack** — the application and its service-mode controls. It
   is outside the agent's authority; specs use the supplied helpers.
4. **External model providers** — subscription or capped API services. They are
   outside the repository trust boundary and receive only orchestrator-selected
   prompts and files.

## Shostack's four questions

| Question | Answer |
|---|---|
| What are we working on? | A file-mediated QA pipeline that turns selected source material into tests, evidence, and audit output. |
| What can go wrong? | Untrusted text can steer a role; a role can disclose private data, mishandle output, acquire excessive agency, or consume unbounded resources. |
| What are we going to do about it? | Pin `reads`, deny discovery and network tools, restrict writes, use deterministic gates, redact archives, and run every role in a Seatbelt profile. |
| Did we do a good job? | Partly. Escape test (a) now passes for spec code inside the broker's runner jail (default-deny writes, no auth home, no host UNIX sockets, allowlisted env, loopback-only network). The `todo` tests below prove two remaining agent-jail gaps for Day 4 (egress proxy and per-shard read scopes) plus one archive-redaction gap. |

## Lethal Trifecta

Simon Willison's "The lethal trifecta for AI agents" (Jun 2025) names three
capabilities that are dangerous together: access to **private data**, exposure
to **untrusted content**, and **a way to communicate externally**. The execution
broker now runs specs in a credential-less, default-deny-write, loopback-only
runner jail, removing spec access to credentials and external hosts. Inside the
agent jail itself, isolated jobs still receive copied database content, declared
inputs contain attacker-controlled text, and automation roles still hold Bash
plus an open network path until Day 4. The permission generator removes skill
discovery and arbitrary task delegation, but that does not make Bash a security
boundary. Day 4 removes Bash from every role, adds the egress proxy, filters
copied credentials per role, and enforces per-shard read scopes.

<!-- BEGIN:CAPABILITY-MATRIX -->
| Role | Read | Write | Execute | Network | Credential | Untrusted Input |
|---|---|---|---|---|---|---|
| `watcher` | `inputs/watch/<date>-data.json` | `work/watch.json` | none | open (gap: Day 4 egress proxy) | copied opencode.db (all rows; gap: Day 4 filter) + subscription | watch (tickets, chat) |
| `strategist` | `inputs/statement-inventory.json`, `inputs/tracker/all-tickets.json`, `inputs/docs/`, `inputs/designs/`, `inputs/source-hierarchy.md` | `work/strategy.json` | none | open (gap: Day 4 egress proxy) | copied opencode.db (all rows; gap: Day 4 filter) + subscription | docs/designs, tracker |
| `analyst` | `inputs/docs/`, `inputs/designs/`, `inputs/tracker/all-tickets.json`, `inputs/source-hierarchy.md`, `inputs/env-capabilities.json`, `inputs/flows.md`, `work/watch.json` | `work/cases/<area>.json` | none | open (gap: Day 4 egress proxy) | copied opencode.db (all rows; gap: Day 4 filter) + subscription | docs/designs, tracker, watcher output |
| `testability-judge` | `work/missing-testids-evidence.json`, `inputs/designs/`, `inputs/tracker/all-tickets.json` | `work/testability.json` | none | open (gap: Day 4 egress proxy) | copied opencode.db (all rows; gap: Day 4 filter) + subscription | app page-text, docs/designs, tracker |
| `automation-api` | `inputs/env-capabilities.json`, `app-facts/urls.json`, `app-facts/testids.json`, `e2e/web/README.md`, `e2e/web/support.ts`, `work/cases/<area>.json` | `e2e/web/`, `work/automation/api-<area>.json` | Bash allowlist | open (gap: Day 4 egress proxy) | copied opencode.db (all rows; gap: Day 4 filter) + subscription | analyst output, app facts, app responses via spec runs, automation-web output |
| `automation-web` | `inputs/env-capabilities.json`, `app-facts/urls.json`, `app-facts/testids.json`, `e2e/web/README.md`, `e2e/web/support.ts`, `work/cases/<area>.json` | `e2e/web/`, `work/automation/web-<area>.json` | Bash allowlist | open (gap: Day 4 egress proxy) | copied opencode.db (all rows; gap: Day 4 filter) + subscription | analyst output, app facts, app responses via spec runs, automation-api output |
| `triage-drafter` | `inputs/environment.json`, `inputs/env-capabilities.json`, `inputs/source-hierarchy.md`, `work/cases/`, `work/testability.json`, `work/evidence/` | `work/triage.json` | none | open (gap: Day 4 egress proxy) | copied opencode.db (all rows; gap: Day 4 filter) + subscription | analyst output, evidence, testability-judge output |
| `auditor` | area: `work/mapping/<area>.md`, `inputs/docs/`, `inputs/designs/`, `inputs/environment.json`, `work/cases/<area>.json`, `work/testability.json`, `e2e/web/<specs-from-area-mapping>`; triage: `work/triage.json`, `inputs/environment.json`, `inputs/env-capabilities.json`, `work/evidence/`, `work/testability.json` | `work/audit/<area>.json` | none | open (gap: Day 4 egress proxy) | copied opencode.db (all rows; gap: Day 4 filter) + api-capped (USD 8) | analyst output, automation-api output, automation-web output, docs/designs, evidence, testability-judge output, triage-drafter output |
<!-- END:CAPABILITY-MATRIX -->

## Threats, controls, and tests

The OWASP mapping follows the [OWASP Top 10 for LLM
Applications 2025](https://owasp.org/www-project-top-10-for-large-language-model-applications/).
Every row names both an enforceable control and a concrete test.

| Threat | What can happen here | Control | Test ID |
|---|---|---|---|
| LLM01 Prompt Injection | Ticket, chat, design, or evidence text can look like an instruction and steer a role. | [`SECURITY_FOOTER` and pinned reads](prompts.ts#L11) | [`injection-storm untrusted text reaches only declared role contexts and fake outputs stay clean`](test/jail-escape.test.ts) |
| LLM02 Sensitive Information Disclosure (auth home) | Before the broker, spec-like code could read the job's copied OpenCode database (`opencode.db`). The broker now runs specs in `buildRunnerSandboxProfile` without an auth home; agent Bash removal completes on Day 4. | [`runner Seatbelt jail` (Day 3 broker; no auth home)](adapters/sandbox.ts#L136) | [`spec-like code cannot read the job's isolated auth home from an automation jail`](test/jail-escape.test.ts), passing for spec code |
| LLM02 Sensitive Information Disclosure (archives) | A secret-like value that a role reads or writes stays in the attempt archive or the pre-audit snapshot. | [`redact()` on the archived prompt, raw output, tool trace, denials and error](orchestrator/archive.ts#L42) (gap, not yet planned: copied `e2e/web/` and output files are not redacted, [archive.ts#L84](orchestrator/archive.ts#L84) and [#L108](orchestrator/archive.ts#L108)) | [`injection-storm untrusted text reaches only declared role contexts and fake outputs stay clean`](test/jail-escape.test.ts) (records); [`attempt archive and pre-audit snapshot redact copied specs and role output`](test/jail-escape.test.ts) (copies, todo) |
| LLM02 Sensitive Information Disclosure (egress) | A jailed process can open an arbitrary outbound TCP connection to exfiltrate data. | [`Seatbelt profile` (gap: Day 4 egress proxy and network-outbound deny)](adapters/sandbox.ts#L95) | [`automation jail documents unrestricted outbound network gap`](test/jail-escape.test.ts) |
| LLM05 Improper Output Handling | Malformed JSON, missing assertions, or ungrounded claims from a model could be trusted or executed without validation. | [`schema validators, deterministic gates, and 1-to-1 item mapping`](orchestrator/gates.ts#L1) | [`deterministic gates enforce strategy rules, area coverage, missing testids, loosened thresholds, and evidence refs`](test/phase2.test.ts) |
| LLM06 Excessive Agency (chained Bash) | The generated allow pattern (`... --flow *`), read as one whole-string glob, also matches a chained suffix (`--flow x && ...`). The test does not run OpenCode 2.4.3's own matcher, which needs a model turn, so whether OpenCode splits a chain before matching is unverified. Either way Bash is not the boundary: the allowed command runs spec code the agent wrote. | [`generated Bash allowlist` (gap: Day 4 removes Bash from all roles)](roles.ts#L352) | [`generated Bash allow pattern matches a chained command suffix as a whole-string glob`](test/jail-escape.test.ts) |
| LLM06 Excessive Agency (cross-shard reads) | An auditor shard can read another shard's `work/audit/` output or files outside its own area. | [`Seatbelt workspace profile` (gap: Day 4 per-shard read scopes)](adapters/sandbox.ts#L62) | [`auditor jail documents cross-shard read gap`](test/jail-escape.test.ts) |
| LLM10 Unbounded Consumption | A runaway loop, retry cycle, or expensive API audit can exhaust quota or API funds. | [`manifest budget caps, per-role api-capped usd_cap, and paused_budget`](orchestrator/engine.ts#L149) | [`multi-area runPool pauses cleanly on role_token_cap and auditor api-capped usd_cap without undefined holes`](test/day1-ci-budget-contracts.test.ts) |
| Skill discovery | A role can load instruction files found on disk through OpenCode's `skill` tool instead of orchestrator-pinned inputs. | [`skill: 'deny'`, beside `task: 'deny'` and `webfetch: 'deny'` in generated permissions](roles.ts#L380) | [`every role denies skill, task, and webfetch`](test/jail-escape.test.ts) |

## injection-storm text flow

The following flow is checked with the fake adapter. Instruction-like text stays
data: the adapter records the declared paths and never follows the text. A fake
key planted beside that text reaches role contexts and is redacted in the
archived prompt, raw output and tool trace; copied specs and output files still
keep it (the archives row above).

| Role | Untrusted text that can reach it | Route |
|---|---|---|
| watcher | watch feed and chat-derived change text | `inputs/watch/*` |
| strategist | tracker, design, and source-inventory text | `inputs/tracker/all-tickets.json`, `inputs/designs/*`, `inputs/statement-inventory.json` |
| analyst | designs, tracker, and watcher output | `inputs/designs/*`, `inputs/tracker/all-tickets.json`, `work/watch.json` |
| testability-judge | page-text evidence, designs, and tracker text | `work/missing-testids-evidence.json`, `inputs/designs/*`, `inputs/tracker/all-tickets.json` |
| automation-api / automation-web | prepared area cases plus app facts and support rules | `work/cases/*`, `app-facts/*`, `e2e/web/*` |
| triage-drafter | evidence, cases, and testability output | `work/evidence/*`, `work/cases/*`, `work/testability.json` |
| auditor | source material, cases, specs, and triage evidence | `inputs/docs/*`, `inputs/designs/*`, `work/cases/*`, `e2e/web/*`, `work/triage.json` |

The matrix and the role permission contract are generated from
`v2/roles.yaml`; hand-editing either generated surface is rejected by
`node v2/contracts.ts --check`.
