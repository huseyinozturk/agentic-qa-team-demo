# v2 threat model

This is the threat model for the deterministic orchestration layer, the
OpenCode agent jail, and the execution broker's runner jail after the egress
proxy, shell removal, filtered credentials, and per-shard read scopes.

## Assets

- Provider credentials used by the job's isolated OpenCode runtime.
- The owner's repository, including source, test helpers, and generated work.
- Benchmark answers kept outside this repository.
- Plan quota and API money.

## Trust boundaries

1. **Orchestrator host** — owns role manifests, gates, state, archives, and
   owner decisions. It is trusted to pin inputs and validate outputs.
2. **Agent jail** — a jailed child process (Seatbelt on macOS; a container or
   bwrap on Linux, chosen by `selectSandboxBackend`) with a workspace, job temp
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
| What are we going to do about it? | Pin `reads`, remove shell execution, expose typed broker MCP tools, restrict egress to provider hosts, filter credentials, restrict writes and shard reads, use deterministic gates, redact archives, and run every role and every spec in a kernel jail (Seatbelt on macOS; a container or bwrap on Linux). |
| Did we do a good job? | The escape suite passes for the runner jail, external network denial, shell removal, per-shard reads, and archive redaction, and the jail contract suite passes on all three jail backends. No `todo` remains. |

## Lethal Trifecta

Simon Willison's "The lethal trifecta for AI agents" (Jun 2025) names three
capabilities that are dangerous together: access to **private data**, exposure
to **untrusted content**, and **a way to communicate externally**. The execution
broker now runs specs in a credential-less, default-deny-write, loopback-only
runner jail, removing spec access to credentials and external hosts. Inside the
agent jail itself, isolated jobs receive only role-filtered database content and
declared inputs contain attacker-controlled text. Automation roles use typed
broker MCP tools instead of shell execution. The permission generator removes
skill discovery and arbitrary task delegation, the jail permits loopback only
(on Linux only the declared ports, through a UNIX-socket bridge), and the egress
proxy applies provider host allowlists.

<!-- BEGIN:CAPABILITY-MATRIX -->
| Role | Read | Write | Execute | Network | Credential | Untrusted Input |
|---|---|---|---|---|---|---|
| `watcher` | `inputs/watch/<date>-data.json` | `work/watch.json` | none | loopback + egress proxy (models.opencode.ai, opencode.ai, api.opencode.ai) | filtered opencode.db (subscription/opencode-go) | watch (tickets, chat) |
| `strategist` | `inputs/statement-inventory.json`, `inputs/tracker/all-tickets.json`, `inputs/docs/`, `inputs/designs/`, `inputs/source-hierarchy.md` | `work/strategy.json` | MCP: validate_output | loopback + egress proxy (models.opencode.ai, opencode.ai, api.opencode.ai) | filtered opencode.db (subscription/opencode-go) | docs/designs, tracker |
| `analyst` | `inputs/docs/`, `inputs/designs/`, `inputs/tracker/all-tickets.json`, `inputs/source-hierarchy.md`, `inputs/env-capabilities.json`, `inputs/flows.md`, `work/watch.json` | `work/cases/<area>.json` | MCP: source_get, source_search, validate_output | loopback + egress proxy (models.opencode.ai, opencode.ai, api.opencode.ai) | filtered opencode.db (subscription/opencode-go) | docs/designs, tracker, watcher output |
| `testability-judge` | `work/missing-testids-evidence.json`, `work/missing-testids-post-flow-evidence.json`, `inputs/designs/`, `inputs/tracker/all-tickets.json` | `work/testability.json`, `work/testability-post-flow.json` | none | loopback + egress proxy (models.opencode.ai, opencode.ai, api.opencode.ai) | filtered opencode.db (subscription/opencode-go) | app page-text, docs/designs, evidence, tracker |
| `automation-api` | `inputs/env-capabilities.json`, `app-facts/urls.json`, `app-facts/testids.json`, `e2e/web/README.md`, `e2e/web/support.ts`, `work/cases/<area>.json` | `e2e/web/`, `work/automation/api-<area>.json` | MCP: spec_lint, spec_list, spec_run | loopback + egress proxy (models.opencode.ai, opencode.ai, api.opencode.ai) | filtered opencode.db (subscription/opencode-go) | analyst output, app facts, app responses via broker, automation-web output |
| `automation-web` | `inputs/env-capabilities.json`, `app-facts/urls.json`, `app-facts/testids.json`, `e2e/web/README.md`, `e2e/web/support.ts`, `work/cases/<area>.json` | `e2e/web/`, `work/automation/web-<area>.json` | MCP: spec_lint, spec_list, spec_run, aria_snapshot | loopback + egress proxy (models.opencode.ai, opencode.ai, api.opencode.ai) | filtered opencode.db (subscription/opencode-go) | analyst output, app facts, app responses via broker, automation-api output |
| `triage-drafter` | `inputs/environment.json`, `inputs/env-capabilities.json`, `inputs/source-hierarchy.md`, `work/cases/`, `work/testability.json`, `work/evidence/`, `work/watch.json`, `inputs/tracker/all-tickets.json` | `work/triage.json` | MCP: validate_output | loopback + egress proxy (models.opencode.ai, opencode.ai, api.opencode.ai) | filtered opencode.db (subscription/opencode-go) | analyst output, evidence, testability-judge output, tracker, watcher output |
| `repair-proposer` | `work/repair-packets/<area>/` | `work/repair-proposals/<area>.json` | MCP: validate_output | loopback + egress proxy (models.opencode.ai, opencode.ai, api.opencode.ai) | filtered opencode.db (subscription/opencode-go) | app page-text, automation-api output, automation-web output, evidence, triage-drafter output, watcher output |
| `auditor` | area: `work/mapping/<area>.md`, `inputs/docs/`, `inputs/designs/`, `inputs/environment.json`, `work/cases/<area>.json`, `work/testability.json`, `e2e/web/support.ts`, `e2e/web/<specs-from-area-mapping>`; triage: `work/triage.json`, `inputs/environment.json`, `inputs/env-capabilities.json`, `work/evidence/`, `work/testability.json` | `work/audit/<area>.json` | MCP: source_get, source_search, validate_output | loopback + egress proxy (models.opencode.ai, opencode.ai, api.opencode.ai) | filtered opencode.db (subscription/opencode-go) | analyst output, automation-api output, automation-web output, docs/designs, evidence, testability-judge output, triage-drafter output |
<!-- END:CAPABILITY-MATRIX -->

## Threats, controls, and tests

The OWASP mapping follows the [OWASP Top 10 for LLM
Applications 2025](https://owasp.org/www-project-top-10-for-large-language-model-applications/).
Every row names both an enforceable control and a concrete test.

| Threat | What can happen here | Control | Test ID |
|---|---|---|---|
| LLM01 Prompt Injection | Ticket, chat, design, or evidence text can look like an instruction and steer a role. | [`SECURITY_FOOTER` and pinned reads](prompts.ts#L11) | [`injection-storm untrusted text reaches only declared role contexts and fake outputs stay clean`](test/jail-escape.test.ts) |
| LLM02 Sensitive Information Disclosure (auth home) | Spec-like code cannot read the isolated OpenCode database, and a role receives only credentials matching its provider and billing mode. | [`runner Seatbelt jail`](adapters/sandbox.ts#L260), [`copyAuthOnlySqliteDb` credential filter](adapters/opencode-home.ts#L39) | [`spec-like code cannot read the job's isolated auth home from an automation jail`](test/jail-escape.test.ts); [`filtered credentials never cross role billing boundaries`](test/day4-egress-mcp-scopes.test.ts) |
| LLM02 Sensitive Information Disclosure (archives) | A secret-like value that a role reads or writes can remain in copied specs or output files in the attempt archive or pre-audit snapshot. | [`redact()` on the archived prompt, raw output, tool trace, denials and error](orchestrator/archive.ts#L141); [`redactFileBytes`](orchestrator/archive.ts#L49) redacts every copied file (specs, `output.json`, `work/`): valid UTF-8 as text, any other bytes as Latin-1 so an ASCII secret inside a binary file is replaced too, and the exact bytes when nothing matches; [`copyWorkspaceFile`](orchestrator/archive.ts#L103) and [`copyWorkspaceDir`](orchestrator/archive.ts#L116) refuse a symlink in any path segment below the workspace and a special file, used by [`archiveAttempt`](orchestrator/archive.ts#L138) and [`snapshotPreAudit`](orchestrator/archive.ts#L203) | [`injection-storm untrusted text reaches only declared role contexts and fake outputs stay clean`](test/jail-escape.test.ts) (records and copies); [`attempt archive and pre-audit snapshot redact copied specs and role output`](test/jail-escape.test.ts) (copies, binary, symlink); [`archive copies refuse a link in any path segment and redact binary, Latin-1, BOM and NUL files`](test/jail-escape.test.ts) |
| LLM02 Sensitive Information Disclosure (egress) | A jailed process could otherwise open an arbitrary outbound TCP connection to exfiltrate data. | [`OpenCode Seatbelt network lockout`](adapters/sandbox.ts#L122), [`EgressProxy`](broker/egress-proxy.ts#L145) with a per-job `Proxy-Authorization` token, provider proxy environment in [`OpenCodeAdapter`](adapters/opencode.ts#L116) | [`OpenCode jail denies external outbound network and permits only loopback`](test/jail-escape.test.ts); [`EgressProxy enforces host and port allowlists and records JSONL events`](test/day4-egress-mcp-scopes.test.ts); [`egress proxy authenticates CONNECT, audits refusals without the token, and survives client resets`](test/midpoint-hardening.test.ts) |
| LLM02 Sensitive Information Disclosure (brain outside, hands inside) | A native multi-provider role could leak its API key to the model process, read another role's key, reach a provider host other than its `base_url` (or a cloud metadata address), follow a redirect, smuggle a request through a profile header, spend on a metered API without a USD cap, or use tools outside its declared reads/writes/MCP scope. | [`cleanSubscriptionEnv` strips `QA_KEY_*` and `*_API_KEY`](adapters/types.ts#L115) from every sandboxed child, [`mergeProfileModels` fail-closed providers and per-role key resolver](roles.ts#L552), [`postJsonViaProxy` CONNECT/TLS EgressProxy client](adapters/native/http-proxy-client.ts#L1) locked to `providerAllowedHosts(base_url)`, refusing redirects and [client-owned or CR/LF headers](adapters/native/http-proxy-client.ts#L114), [`nonRoutableProviderHostReason`](broker/egress-proxy.ts#L76) refusing metadata, link-local and IPv4-mapped hosts, a native driver refused under subscription billing and an [in-job USD and token budget](orchestrator/engine.ts#L531), and the kernel-jailed [`native-tool-worker.ts`](adapters/native-tool-worker.ts#L1) with role reads/writes/MCP scopes and runtime API-key scrubbing in [`native-adapter.ts`](adapters/native/native-adapter.ts#L1) | [`native multi-provider roles isolate keys, scope tools, and meter native drivers through loopback stubs`](test/native-multi-provider.test.ts); [`HTTPS goes through an authenticated CONNECT tunnel with certificate checks, chunked and length framing, caps and socket teardown`](test/native-provider-hardening.test.ts); [`provider base_url refuses metadata, unspecified, link-local, multicast and IPv4-embedding hosts`](test/native-provider-hardening.test.ts); [`native drivers cannot run under subscription billing, and fallbacks get the same spend bounds`](test/native-provider-hardening.test.ts); [`the engine passes the remaining role USD budget so one native job pauses the run at the cap`](test/native-provider-hardening.test.ts) |
| LLM02 Sensitive Information Disclosure (portable jail) | On Linux, spec code or an agent could read `$HOME`, the repository, the control folder or another job's files, reach an external host or an undeclared host port, receive secret-named host variables, or keep a container running after a timeout. | [`mountableHostPath` mount policy](adapters/sandbox-backend.ts#L424), [`LOOPBACK_LAUNCHER` UNIX-socket bridge for declared ports](adapters/sandbox-backend.ts#L775), [`jailEnvironment`](adapters/sandbox-backend.ts#L705), [`trackSandboxChild` teardown](adapters/sandbox-backend.ts#L147), [`assertInternalContainerNetwork` check at every container spawn](adapters/sandbox-backend.ts#L1252), [`runJailContractSuite`](adapters/jail-contract.ts#L130) | [`live bwrap contract suite passes on Linux`](test/jail-contract.test.ts); [`live container contract suite passes`](test/jail-contract.test.ts); [`live Seatbelt contract suite passes on macOS`](test/jail-contract.test.ts); [`live container timeout removes the container even when it ignores SIGTERM`](test/jail-contract.test.ts); [`mount policy binds repository paths under $HOME and refuses grants that expose protected roots`](test/jail-contract.test.ts); [`container-* jobs check at every spawn that their network is internal, and refuse otherwise`](test/jail-contract.test.ts); [`loopback relays deliver a 2 MiB reply in full to a reader that pauses`](test/jail-contract.test.ts); [`bwrap never binds a shared Node prefix such as ~/.local whole, and keeps npx a symlink`](test/jail-contract.test.ts); `runnerCommand` and `OpenCodeAdapter` on each backend in [jail-contract.test.ts](test/jail-contract.test.ts) |
| LLM02 Sensitive Information Disclosure (runner test accounts and remote staging egress) | Runner-only test account credentials could leak into an LLM agent jail, runner output, evidence or archives; a spec or snapshot worker could reach a non-loopback host or a plain-http staging target. | [`resolveActorEnv`](orchestrator/actor-env.ts#L32) injects only `QA_ACTOR_*` into the runner jail, [`cleanSubscriptionEnv`](adapters/types.ts#L115) strips `QA_TEST_CRED_*` and `QA_ACTOR_*` from every agent jail and tool worker, [`jailEnvironment`](adapters/sandbox-backend.ts#L705) exposes actor credentials only to runner jails, [`scrubSecrets`](orchestrator/actor-env.ts#L93) scrubs runner output, evidence packets and archives, [`planTargetEgress`](orchestrator/target-egress.ts#L72) refuses non-loopback http and requires `--allow-remote-target` plus `target.allow_hosts` for https, and remote traffic runs through a per-run loopback [`EgressProxy`](broker/egress-proxy.ts#L145) | [`API-only range skips testability, never wakes automation-web, and executes the live API spec with runner-only actors`](test/clearledger-fake-e2e.test.ts); [`remote target egress refuses non-loopback http and unapproved https, and opens an allowlisted EgressProxy only with the flag`](test/clearledger-fake-e2e.test.ts) |
| LLM05 Improper Output Handling | Malformed JSON, missing assertions, or ungrounded claims from a model could be trusted or executed without validation. | [`schema validators, deterministic gates, and 1-to-1 item mapping`](orchestrator/gates.ts#L1) | [`deterministic gates enforce strategy rules, area coverage, missing testids, loosened thresholds, and evidence refs`](test/phase2.test.ts); [`grounded checkAuditGate rejects untyped, unresolved, out-of-area, escaped and unquoted refs`](test/day12-reports-audit-gate.test.ts) |
| LLM06 Excessive Agency (broker tools) | A model could try to invoke a tool outside its role's contract. | [`mcp_tools` validation and OpenCode permission generation](roles.ts#L383), [`ExecutionBroker` token enforcement](broker/server.ts#L35) | [`all roles deny Bash and automation roles use only broker MCP tools`](test/jail-escape.test.ts); [`Day 4 role manifest removes Bash and limits MCP tools by role`](test/day4-egress-mcp-scopes.test.ts) |
| LLM06 Excessive Agency (broker host reads) | The broker runs outside every jail, so a symlink planted in the workspace could make `spec_lint`, `spec_list` or `spec_run` read a host file on a role's behalf, and an agent's own runs could mix into the workspace's cumulative `results/runs.jsonl`. | [`resolveRegularFile`](orchestrator/safe-fs.ts#L51) and [`walkRegularFiles`](orchestrator/safe-fs.ts#L223) refuse a symlink in any segment; [`spec_run` private results folder](broker/tools.ts#L982) with the workspace runner copy, which no role or jail can write | [`broker ignores symlinked app facts, symlinked web source files and symlinked source folders`](test/cleanup-hardening.test.ts); [`spec lint ignores symlinked e2e config, smoke allowlist and testability files`](test/cleanup-hardening.test.ts); [`broker ignores symlinked case files and a symlinked work/cases folder`](test/cleanup-hardening.test.ts); [`spec lint refuses a spec reached through a symlinked e2e/web folder`](test/cleanup-hardening.test.ts); [`no role and no runner jail can write the workspace runner copy that spec_run executes`](test/cleanup-hardening.test.ts); [`spec_run runs real specs to the right verdict on the agent path and the private-results path`](test/cleanup-hardening.test.ts) |
| LLM06 Excessive Agency (cross-shard reads) | An auditor shard could otherwise read another shard's `work/audit/` output or files outside its own area. | [`resolveShardReadScope`](roles.ts#L889) with [`mappingHelperPaths`](roles.ts#L1064) and [`workspace read literals`](adapters/sandbox.ts#L61); [`auditorAreaWebFiles`](roles.ts#L1037) keeps the audit gate's `spec:` targets to the same files | [`auditor shard reads only its mapping, cases, and mapped specs`](test/jail-escape.test.ts); [`auditor prompt and shard scope use only mapped specs and reject escaping symlinks`](test/day4-egress-mcp-scopes.test.ts); [`auditor helper grants end import cycles, never open another spec, and refuse links in any segment`](test/day4-egress-mcp-scopes.test.ts); [`area checkAuditGate accepts spec: targets in the helpers and support file its jail reads, and nothing else`](test/day12-reports-audit-gate.test.ts) |
| LLM10 Unbounded Consumption | A runaway loop, retry cycle, or expensive API audit can exhaust quota or API funds. | [`manifest budget caps, per-role api-capped usd_cap, and paused_budget`](orchestrator/engine.ts#L660) | [`multi-area runPool pauses cleanly on role_token_cap and auditor api-capped usd_cap without undefined holes`](test/day1-ci-budget-contracts.test.ts) |
| Skill discovery | A role can load instruction files found on disk through OpenCode's `skill` tool instead of orchestrator-pinned inputs. | [`skill: 'deny'`, beside `task: 'deny'` and `webfetch: 'deny'` in generated permissions](roles.ts#L1005) | [`every role denies skill, task, and webfetch`](test/jail-escape.test.ts) |

## injection-storm text flow

The following flow is checked with the fake adapter. Instruction-like text stays
data: the adapter records the declared paths and never follows the text. A fake
key planted beside that text reaches role contexts and is redacted in the
archived prompt, raw output and tool trace, and in every copied spec and output
file (the archives row above).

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
