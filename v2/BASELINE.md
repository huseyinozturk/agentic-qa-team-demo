# Agentic QA v2 baseline

This is the current deterministic baseline, not the Day 1 baseline. The role
contracts are generated in [CONTRACTS.md](CONTRACTS.md); that file is the
source-backed summary of each role's inputs, output, evidence, billing and gate.
The threat model is [THREAT-MODEL.md](THREAT-MODEL.md), and the pre-registered
held-out protocol is [EVAL-PROTOCOL.md](EVAL-PROTOCOL.md).

## Roles

The nine roles are `watcher`, `strategist`, `analyst`, `testability-judge`,
`automation-api`, `automation-web`, `triage-drafter`, `repair-proposer` and
`auditor`. The orchestrator is the only component that hands work from one role
to another. `repair-proposer` is the role added after the Day 1 baseline; it
proposes owner-approved repairs and cannot edit or run a spec.

## Current deterministic baseline

- **Nine role contracts, one source.** `v2/roles.yaml` declares reads, writes,
  tools, MCP tools, billing, retries, timeout and gate for every role.
  `v2/contracts.ts` renders `v2/CONTRACTS.md` and checks it byte-for-byte.
- **AST mapping.** `v2/orchestrator/mapping-ast.ts` parses every spec with
  `ts.createSourceFile`; the legacy text scanner in
  `v2/orchestrator/mapping.ts` is kept as a cross-check. The repository's 15 web
  specs produce zero AST findings and the two scanners agree
  (`v2/test/day7-ast-mapping.test.ts`).
- **Dual jail and execution broker.** An agent job runs in a kernel jail with no
  shell; specs run in a second, credential-free runner jail behind the
  `qa-bench` broker. macOS uses Seatbelt; Linux uses bwrap or a Docker or
  Podman container through the `SandboxBackend` interface in
  `v2/adapters/sandbox-backend.ts`. The broker owns `spec_lint`, `spec_list`,
  `spec_run` and `aria_snapshot`, the read-only `validate_output` gate tool,
  plus five read-only connectors
  (`source_get`, `source_search`, `tracker_search`, `tracker_get_issue` and
  `chat_history`, in `v2/broker/connectors.ts`), and holds no model credential.
  `validate_output` takes no arguments: it reads only the output path the
  orchestrator pinned for the job and runs that role's exact deterministic gate
  against gate inputs pinned in broker memory (`v2/broker/validate-output.ts`).
- **Kernel-enforced shard scopes.** The role's declared `reads:` and `writes:`
  become the jail's read and write set. An auditor shard gets its own mapping
  table, cases, sources, and only the specs and helpers named by that mapping.
  The jail scope (`resolveShardReadScope`) and the audit gate's file list
  (`auditorAreaWebFiles`) both come from `mappingSpecPaths` and
  `mappingHelperPaths` in `v2/roles.ts`, so the gate accepts exactly what the
  shard could open (`v2/test/jail-escape.test.ts`,
  `v2/test/day4-egress-mcp-scopes.test.ts`).
- **Archive redaction and 0 `todo` tests.** The attempt archive and pre-audit
  snapshot redact prompts, raw output, tool traces and copied files; a symlink in
  any path segment is refused (`v2/orchestrator/archive.ts`). The suite reports
  0 fail and 0 `todo`.
- **Run report and PRD analysis.** `v2/report.ts` writes cost, unit costs,
  security and gate lines, and the auditor's largest per-shard attempt.
  `v2/prd-analysis.ts` writes `work/prd-analysis.md` with the full statement to
  assertion chain. The engine writes both before the verify stamp.
- **Repair proposals and fresh triage.** `v2/orchestrator/repair.ts` builds a
  capped `RepairPacket`, enforces the five D3 check groups, trials the patched
  copy and guards known kills. `v2/cli.ts decide` applies only an owner-approved
  proposal after `before_sha256` verification; only dependent jobs reopen and
  `priorRetries`/usage are preserved.
- **G-Eval judge, calibration and planted audit defects.**
  `v2/evals/judge.ts` enforces temperature 0, cross-family judging and strict
  verdict validation. `v2/evals/calibrate.ts` owns the stratified sample,
  Cohen's kappa and the `kappa >= 0.6` gate. The audit-defect harness defines 12
  planted defects of 4 kinds on 3 pre-selected shards.
- **Bench tools without v1 code.** The repository is v2-focused (owner
  decision, 11 Dec 2026): the v1 team, its demo and its build documents are gone
  from the tree and remain in the git history. `scripts/answer-key.ts` and
  `scripts/source-coverage.ts` read a v2 workspace directly, and
  `scripts/score.ts` grades the bundle that `node v2/cli.ts export` writes. The
  TokenMart bench
  (`be/`, `web/`, `mobile/`, `integrations/`, `mock-tools/`, `bugs/`,
  `scenarios/`, `answer-key/`, `runner/` and the `control/` CLI) stays, and the
  source hierarchy is `docs/source-hierarchy.md`.
- **Pre-registered evaluation.** `v2/EVAL-PROTOCOL.md` fixes the held-out
  scenarios, metrics, thresholds, minimum `n = 3`, pass@k/pass^k reporting,
  judge rules, caps and stopping rules before the first held-out run.

## Day 1 gaps: what closed and what did not

The Day 1 baseline carried six gaps from the v2 plan's first review. Five are closed
(the per-shard auditor context by the December 2026 measurement) and one is
unchanged:

- **Closed: regex-only mapping.** The legacy text scanner is no longer the only
  assertion mapper; the AST scanner is primary and the text scanner is the
  cross-check (`v2/orchestrator/mapping-ast.ts`,
  `v2/test/day7-ast-mapping.test.ts`).
- **Closed: open network and a readable auth home.** The agent jail has
  loopback-only egress through the proxy. The runner jail reaches only
  loopback: on Linux only the declared ports or an internal container network,
  while Seatbelt on macOS allows any loopback port. Agent-written spec code now
  runs in the runner jail, where it cannot read the job's isolated auth home;
  in the agent jail only OpenCode itself reads it (`v2/broker/egress-proxy.ts`,
  `v2/test/jail-escape.test.ts`, `v2/test/jail-contract.test.ts`). An agent
  jail cannot reach an arbitrary host.
- **Closed: Bash in the automation roles.** Shell execution is gone from every
  role. Automation roles use typed broker MCP tools (`v2/roles.yaml`,
  `v2/test/jail-escape.test.ts`).
- **Closed: `reads:` declared only.** `reads:` is enforced in three layers:
  `v2/roles.ts` resolves the per-role and per-shard scope and generates the
  OpenCode permissions, `v2/adapters/sandbox.ts` turns that scope into the
  macOS Seatbelt profile, and `v2/adapters/sandbox-backend.ts` applies the same
  scope on the bwrap and container backends (`v2/test/jail-escape.test.ts`,
  `v2/test/jail-contract.test.ts`).
- **Closed: the per-shard auditor context.** Measured in the December 2026
  series: across the 8 measured v2 runs (2 development, 6 held-out) the
  per-shard auditor cumulative peak was 623,651 to 1,238,065 tokens, against
  the 3.83M cumulative tokens of the monolithic baseline in
  `v2/LESSONS-LEARNED.md` section 5, with 0 context-exhaustion failures
  (`docs/eval-report-2026-12.md` section 5).
- **Unchanged: the brief's external sources.** The v2 plan's external source
  references are still not independently verified here; the published documents
  do not cite them.

## Also added since Day 1

- A subscription role no longer receives the paid API credential; the isolated
  OpenCode home receives only the rows for the role's provider and billing
  (`v2/adapters/opencode-home.ts`, `v2/test/day4-egress-mcp-scopes.test.ts`).
- An execution is checkpointed. A resume reuses it while the spec, flag and
  application-build hashes (`specHash`, `flagsHash`, `appBuildHash`) are
  unchanged; a changed spec, flag or application build starts a new
  `executionId` (`v2/orchestrator/engine.ts`, `v2/orchestrator/state.ts`,
  `v2/test/day10-repair-fresh-triage.test.ts`,
  `v2/test/run-identity-app-build.test.ts`).
- Triage and audit claims are grounded by code, not accepted because a model
  asserts them (`v2/orchestrator/gates.ts`,
  `v2/test/day10-repair-fresh-triage.test.ts`,
  `v2/test/day12-reports-audit-gate.test.ts`).
- A repair never writes a spec before owner approval; a model-written
  `before_sha256`, `decision` or `verification` is stopped
  (`v2/orchestrator/repair.ts`, `v2/test/day10-repair-fresh-triage.test.ts`).
- Native model provider adapters run next to the OpenCode adapter: `anthropic`,
  `openai`, `gemini` and `openai-compatible` (`v2/adapters/native/`), with
  per-role model assignment in the target profile, keys that stay in the
  orchestrator process and a jailed tool worker. They are tested against
  loopback stubs (`v2/test/native-multi-provider.test.ts`,
  `v2/test/native-provider-hardening.test.ts`).
- The runner can reach a remote test environment with `--allow-remote-target`:
  HTTPS only, exact hosts from `target.allow_hosts`, through a proxy created for
  the run (`v2/orchestrator/target-egress.ts`,
  `v2/test/clearledger-fake-e2e.test.ts`). The default stays loopback.
- A `semantic-first` project runs without test ids: one `locatorPolicy`
  (`v2/orchestrator/locator-policy.ts`) serves the prompts, `spec_lint`, the
  testability stage, the repair checks, publication and the report, and a
  missing test id is non-blocking testability debt. The frozen `testid-only`
  bench profile is unchanged (`v2/test/locator-policy-phase1a.test.ts`,
  `v2/test/profile-tokenmart-parity.test.ts`).
- Enforced test design is open-world: a refusal case needs a source that closes
  the rule and agrees with its allowed actors, actors and states must be
  grounded, events must come from a cited source, and vague wording
  becomes a standard owner question, in English and Turkish
  (`v2/orchestrator/rule-closure.ts`, `v2/orchestrator/vagueness.ts`,
  `v2/orchestrator/cue-packs.ts`). Case suggestions work in Schema v3 areas
  (`v2/case-suggestions-v3.ts`). The bench profile does not enforce test design
  and is unchanged (`v2/test/open-world-design-phase1b.test.ts`,
  `v2/test/profile-tokenmart-parity.test.ts`).
- A project workspace separates what is verified, observed and unanswered. Owner
  answers are citable, hashed requirements (`v2/owner-answers.ts`,
  `v2/owner-answer-changes.ts`); changing one makes the cases that cite it stale
  for a skipped Analyst, for publication and for pending case suggestions. Gaps in
  the documents wait in their own queue (`v2/onboarding-questions.ts`), which
  leaves normal runs green and holds a release at exit `2`, or at exit `3` when
  it cannot be read. Expectations that rest only on sources marked `stale` are
  refused, and a passing case without a source confirmed as current counts as
  observed, not verified (`v2/orchestrator/source-freshness.ts`). Bench workspaces have no queue and an
  unchanged inventory (`v2/test/onboarding-phase1c.test.ts`,
  `v2/test/profile-tokenmart-parity.test.ts`).
- A project target can be captured signed in. The profile's optional `auth`
  section says how, the actor's environment variables hold the credentials, and
  one entry point (`v2/orchestrator/capture-session.ts`, jail side
  `v2/broker/capture-auth.ts`) serves `aria_snapshot` and the visual check. A
  sign-in that cannot be proven is an error, never a guest page; session values
  are replaced in snapshots, errors and reports and masked in screenshots, and
  the private folder is always removed. An error answer is never a signed-in
  page, the page's storage is read outside its own scripts, and nothing the page
  throws is quoted. `visual-check` also takes `--allow-remote-target`, and the
  guest screens of a project follow its profile. The bench app's sign-in, its tool contract and the
  prompts are unchanged (`v2/test/signed-in-capture-phase1d.test.ts`,
  `v2/test/profile-tokenmart-parity.test.ts`).
- Screens without a current design are checked too. `screens.json` version 2
  declares `design_status` per screen, and each of its screens also reports
  console errors and 5xx responses, cleaned of session values and of whatever
  looks like a secret (`v2/visual-page-text.ts`). A stale design is never
  compared. A person can approve a live screenshot as a baseline
  (`visual-baseline approve`, `v2/visual-baselines.ts`); it is stored in the
  control folder and compared under its own rubric, which asks about regression
  only. An unapproved, changed or drifted baseline ends the comparison with exit
  `3`. Version 1 files and the visual bench keep their three checks
  (`v2/test/visual-v2-phase2.test.ts`, `v2/test/visual-bench.test.ts`).
- What an application has can be compared with its documents before a first run.
  `discover` (`v2/discovery/`) opens pages in the runner jail, as a guest or as an
  actor, and reads OpenAPI and GraphQL descriptions, at `$0`. It only navigates:
  the browser has no network of its own, and the worker fetches nothing but
  reads that pass the deny-list, the host rules and the limits. Each route, form
  and operation is documented, only in the application, or in conflict, and waits
  in `<controlDir>/discovery-ledger.json`, never in the Decision Inbox.
  `decide-discovery` turns a person's own statement into an owner answer with the
  origin `discovery`. The Analyst gate rejects every rule, case and check item
  that names a discovery as its source, and an unconfirmed discovery changes no
  count, prompt or exit code (`v2/test/discovery-phase3.test.ts`). The bench
  profile and its prompts are unchanged
  (`v2/test/profile-tokenmart-parity.test.ts`).
- The network calls of one journey can be profiled beside the pipeline, at `$0`.
  `perf-profile` (`v2/perf/`) runs a project spec unmodified and gives each call
  the check item that waited for it, or opens a list of routes as a guest or as an
  actor, whose calls never have an item. It reports duplicate calls, N+1,
  waterfalls, polling and large answers as advice, with the React StrictMode
  caveat. Calls stay in memory until the jail and the host have removed session
  values, header values, query values and bodies, and the jail of a spec run can
  write no file outside the browser's temporary folder. Profiles are kept in
  `<controlDir>/perf/`; the report shows their numbers apart, and no count, exit
  code or inbox depends on them (`v2/test/perf-profile-phase4a.test.ts`).
- A saved profile can become a k6 load script, at `$0` and without a model.
  `perf-synth` (`v2/perf/synth.ts`) sends the recorded calls in waves, parallel
  ones with `http.batch` and an explicit limit, and gives the same bytes for the
  same input. Every hidden path segment, query value, application header and body
  needs a rule in `perf-correlations.json`; one missing rule ends it with exit
  code `3` and no script, and a file that holds a secret is refused. `--verify`
  replays the script once with one virtual user in the runner jail and compares
  count, method, path template, status class and order with the trace; an exit code
  of `0` from k6 is no verdict. Scripts are kept in `<controlDir>/perf/scripts/`
  and no gate reads them (`v2/test/perf-synth-phase4b.test.ts`).
- A checked load script can run with a few virtual users, at `$0`, when a person
  approved it. `perf-approve` (`v2/perf/approvals.ts`) binds an approval to the hash
  of the script, the scheme, host and port of each surface in its check and caps of
  at most 10 users, 60 seconds and 25 requests per second; `perf-approvals` lists and
  revokes. `perf-run` (`v2/perf/run.ts`) refuses everything that does not match before
  k6 starts, allows one run of a workspace at a time, removes every `K6_*` variable,
  passes the caps as flags and compares the numbers with them afterwards. A run
  without a complete journey or a passed check, with a failed check or over a cap is
  saved as `failed` and exits `3`, whatever k6 returned. A recording that changed
  after the script was compiled stops an approval, a run and an export. Results are
  `observed_only` in `<controlDir>/perf/runs/`, without a secret. `perf-export`
  (`v2/perf/export.ts`) writes the checked script, its hashes and instructions to a
  new folder for load tests on other infrastructure. No count, exit code of the
  pipeline, report or inbox depends on any of it
  (`v2/test/perf-run-phase4c.test.ts`).
- **Bench-only:** ClearLedger has seeded bugs and a kill matrix, at `$0`. They
  measure the QA team on the demo application and are no part of how the team works
  on a real project. `v2/evals/clearledger/seeded-bugs.yaml` holds 15 bugs (12 API,
  3 Web), each a small patch that is applied alone to a temporary copy of
  `demo-app/`, never to the repository. `kill-matrix.ts --mode validity` checks the
  bugs with ClearLedger's own tests: a clean copy passes, and each bug makes its named
  test fail first and for the documented reason. That is the validity of the bug list,
  not a detection score of the team. `--mode specs` runs the generated specs of one
  ClearLedger workspace against a clean copy and each bug, with a new server and new
  data for every run; any other workspace is refused. A case that fails once on the
  clean copy is excluded and no stable case is an error. A crash, a timeout, a failed
  pre-flight or a request without an answer, on the clean copy too, is an `infra_error`
  that voids the run without a kill rate. A leak scan keeps the bug list out of the application,
  a new workspace, the prompts, and what the server answers and logs
  (`v2/evals/clearledger/leak-scan.ts`, `v2/test/clearledger-kill-matrix.test.ts`).
- **Bench-only:** ClearLedger v2 is a new clean baseline: its documents and its
  application were compared and brought into line, in the application where it was
  wrong and in the document where that was unclear. v1 is ClearLedger as of commit
  `5e37317`. v2 changes the input of every role: 668 document statements instead of
  628, two more seeded managers (a second one in Engineering and one in Operations, no
  new seeded expense), and five actors that sign in, each with its department, instead
  of three without one. The 15 seeded bugs and their patches are unchanged and all 15
  are valid on v2. A result measured on v1 is therefore not directly comparable with
  one measured on v2; label every ClearLedger result with its version. No model run on
  v2 is recorded here.
- A run checks its target before the first model turn, at `$0`: the profile and
  addresses, the health of the services, which API the served web build calls, and
  one request as a browser would send it. A failure stops the run as an
  `infra_error`, and a web build that changes during a run stops it too
  (`v2/orchestrator/preflight.ts`, `v2/test/preflight.test.ts`). On the bench each
  stack has its own web build, so a test run no longer replaces the one that is
  being served (`control/stack.ts`, `control/test/stack.test.ts`).
- Three general checks came out of the diagnosis of the December 2026 kill rates
  (`docs/adr/variance-preflight-diagnosis-2026-12.md`). `error:app-network-rewrite`
  refuses a spec that sends the page's requests to another address or replaces its
  `fetch`; delaying, stubbing, aborting and watching requests stay allowed.
  `flag:unstimulated-reread` warns about a value that is checked twice with nothing
  done in between. The case gate warns with the rules that only blocked cases cover
  and the question that would release them. The effect on a live run is
  `[not measured: pending owner approval]`
  (`v2/orchestrator/mapping-ast.ts`, `v2/orchestrator/gates.ts`,
  `v2/test/variance-funnel.test.ts`).
- **Real:** those last two warnings go back to the writer once per job and input, on
  the first output of an analyst or automation job that has one, for every profile. An
  attempt that fails its schema does not spend that round, and new inputs start a new
  one, also for a paused job. The writer fixes the finding or
  gives a reason: an opt-out comment or `warning_opt_outs[]` for a flagged check,
  `blocked_only_acknowledged` with a reason for a blocked-only rule. A reason needs at
  least 15 characters and must not be generic, repeat the flag or hold invisible
  characters. After the round the finding is a warning again, so it never fails a job
  by itself, and the round does not use up a retry.
  `spec_lint` and `validate_output` answer as the gate does. Kept checks stand in
  `work/mapping/` and the run report, untested rules in the run report and
  `work/prd-analysis.md`. The first prompt of a job is unchanged, but a later run has a
  feedback loop that the December 2026 runs did not have, so the two are never pooled.
  The effect is `[not measured: pending owner approval]`
  (`v2/orchestrator/warning-routing.ts`, `v2/test/warning-routing-step1.test.ts`,
  `docs/adr/95pct-detection-loop-and-stimulus-gates.md`).
- **Real:** a case can name the event that causes its outcome (`stimulus_contract`), and
  must do so under `test_design.enforce: true` when it covers a state transition, a value
  after a change, concurrent submissions, combined filters or ignored input. A source gate
  refuses a spec without that event, with its checks on the wrong side of it, with one
  action where two should overlap, with fewer than two filters, or with nothing that shows
  a refused event arrived. For state changes and filters the engine then runs the spec
  without the event, in a temporary copy and the runner jail: a spec that still passes is
  refused as blind, and a crash or a failure that names no outcome is inconclusive, never a
  success. A repair may not remove or weaken the event. The mapping and the run
  report count the results. The TokenMart prompts are unchanged. The effect is
  `[not measured: pending owner approval]` (`v2/orchestrator/stimulus-gate.ts`,
  `v2/orchestrator/stimulus-trace.ts`,
  `v2/orchestrator/stimulus-deletion.ts`, `v2/test/stimulus-gate-step2.test.ts`,
  `docs/adr/95pct-detection-loop-and-stimulus-gates.md`).
- **Real:** before the final audit, a first cross-family audit can send weak specs back to
  the writer, for one round per area, or two at most. It is on under
  `test_design.enforce: true` and off for `v2/profiles/tokenmart.yaml`; the profile
  section `audit_rework` or the engine option `auditRework` changes that. The writer may
  only add. Code compares every file below `e2e/` with a record made before, repeats the
  static and stimulus gates and runs a changed spec three times. A missing or weaker
  assertion, a file outside the flagged specs, one red run or a blind spec puts the old
  bytes back. The final auditor never sees the first audit or the rework. When there was
  nothing to rework, the first audit is kept as the final one and not paid for twice. The
  effect is `[not measured: pending owner approval]` (`v2/orchestrator/audit-rework.ts`,
  `v2/test/audit-rework-step3.test.ts`,
  `docs/adr/95pct-detection-loop-and-stimulus-gates.md`).
- **Real:** under `test_design.enforce: true` more wording calls for a test design, in
  English and Turkish: lifecycles without a declared state word, ignored, repeated or
  rejected input, filters, computed figures and controls hidden from a role. An ordinal
  "second" and a placeholder such as `<id>` no longer read as a limit. A sampled lifecycle
  must refuse one backward and one step-skipping transition, and leaving a terminal
  state. The effect is `[not measured: pending owner approval]`
  (`v2/orchestrator/cue-packs.ts`, `v2/orchestrator/transition-sampling.ts`,
  `v2/orchestrator/design-obligations.ts`, `v2/test/v3-triggers-step4.test.ts`,
  `docs/adr/95pct-detection-loop-and-stimulus-gates.md`).
- **Real:** a target profile can name hash routes (`/#/orders`), and every reader keeps
  them. `spec_run` returns the start of the page a failed web case ended on: only the aria
  tree, scrubbed before it is cut, marked untrusted, for at most four cases per call. For a
  project target, a ready case and a spec may not name a loopback address with a port; an
  address that is input of a test belongs in `input_values`. The effect is
  `[not measured: pending owner approval]` (`v2/orchestrator/aria-excerpt.ts`,
  `v2/orchestrator/loopback-origin.ts`, `v2/test/stage5-track-a.test.ts`, Track A of
  `docs/adr/stage5-packet-decomposition.md`).
- **Real, opt-in (`automation.mode: packets`):** Stage 5 asks a model for a few specs at a
  time and does the rest in code: plan, page atlas, two runs per case, classification,
  assembly. A packet job writes only its pinned specs and its answer, cannot read the case
  file and has `spec_lint` as its only tool. A draft that never passed may be fixed twice
  within a syntax guard; a spec that passed once is never reopened. Results and drafts are
  saved per case, so a run that stopped at a cap goes on at the case where it stopped
  (`v2/orchestrator/stage5/driver.ts`, `v2/orchestrator/stage5/verify.ts`,
  `v2/test/stage5-track-b2.test.ts`, Track B of `docs/adr/stage5-packet-decomposition.md`).
- **Real:** Stage 7 runs in shards when more than 20 cases failed. Each area gets its own
  triage job, in parts of at most 20 failing cases, and a decision that spans areas gets one
  more. The role of a shard names the exact files it may open, so its jail and its gate
  refuse the evidence of another area. Code merges the answers, the merged output passes
  the full gate, and only then is there a `work/triage.json`. A repair reopens the shards
  of its area and no other. Up to 20 failures run as the one job of before, with the same
  prompt. In both modes a draft may quote the page text of a testability decision, and a
  clarification without a failing case may quote the record of its question; a bug may not.
  So a shard without a failing case can hand in its drafts. The number of failures decides,
  never the target. The effect on cost and triage quality is
  `[not measured: pending owner approval]`
  (`v2/orchestrator/triage-shards.ts`, `v2/test/stage7-triage-sharding.test.ts`, Package 1
  of `docs/adr/stage5-95pct-visibility-and-stage7-sharding.md`).
- **Real, with `automation.mode: packets`:** the page atlas of Stage 5 also knows the named
  parts of a page with a test id, its form fields, what only a phone or only a desktop
  shows, what opens behind up to three menu or dialog buttons (Round 2 below adds plain
  buttons), and which names a locator cannot tell apart. It records roles and names only: no value, no option of a list, no text
  of an overlay, no computed style. The phone and the clicks run under a network quarantine
  that lets only reading requests pass, and whatever fails there costs that look and never
  the page. The author prompt no longer takes the expected text from the page. An atlas of
  an earlier version (the current one is 3) is captured again once, so packets that were
  finished are written again once. The effect on clean stability and on found bugs is
  `[not measured: pending owner approval]` (`v2/broker/page-probes.ts`,
  `v2/orchestrator/stage5/atlas-structure.ts`, `v2/test/stage5-package2-visibility.test.ts`,
  Package 2 of `docs/adr/stage5-95pct-visibility-and-stage7-sharding.md`).
- **Real, with `automation.mode: packets`:** a draft that calls a matcher or a locator
  method that Playwright does not have fails in `spec_lint`, and a closed table says what to
  write instead. After the first check of an outcome four causes in the script get a draft
  fix where they went to triage before: such a call, an action on the wrong kind of element,
  a hidden control of which the atlas saw a visible twin in another part of the page, and a
  refused call of the setup. When no fix gets past them the case has failed and goes to
  triage as before, also when the run was paused between two rounds. In return a fix may do
  less: a name that the case states stays in every check, `.first()` stands only in a check
  that something is there, and a dialog has to be known to the case or to the atlas. When drafts fail together, two of them lead one after
  the other, and then each of the others gets a fix of its own while the area has turns. The
  effect on clean stability, on found bugs and on cost is
  `[not measured: pending owner approval]` (`v2/orchestrator/stage5/classify.ts`,
  `v2/orchestrator/stage5/action-repair.ts`, `v2/orchestrator/stage5/page-facts.ts`,
  `v2/test/stage5-package3-guards.test.ts`, Package 3 of
  `docs/adr/stage5-95pct-visibility-and-stage7-sharding.md`).
- **Real, with `automation.mode: packets`:** a customer may say in the profile where an
  actor belongs (`actors.<id>.attributes`, such as a tenant), and an author sees it next to
  the role. When the application refuses a setup call with 401 or 403, a fix may sign in
  another actor, but only for a session that neither the event nor a check of an outcome can
  reach, and only an actor whom the documents allow and whose tags are the same. A draft
  that passes with and without its event, on the web or of an API, gets one round for up to
  three more checks, also when the profile turns the draft fix off. A web check looks at an
  element and an API check at a field of an answer that the draft already holds, each with a
  value that its own item states. The new text counts only when it passes twice and then
  notices that the event is gone. Otherwise the draft of the author stays, without a result.
  A missing capability that the runner has is asked about once more; a claim that stays is marked
  `missing_need_contested`, and the report lists it as a failure. How often a round starts,
  and the effect on clean stability, on found bugs and on cost, are
  `[not measured: pending owner approval]` (`v2/orchestrator/stage5/setup-actor.ts`,
  `v2/orchestrator/stage5/strengthen-guard.ts`, `v2/orchestrator/stage5/capabilities.ts`,
  `v2/test/stage5-package4-grounding.test.ts`, Package 4 of
  `docs/adr/stage5-95pct-visibility-and-stage7-sharding.md`).
- **Real, with `automation.mode: packets` (Round 2):** five gaps of single-page
  applications and of a setup in several calls are closed in code, each checked at `$0` only.
  - A web author is told to check what a case calls hidden with `toBeHidden()`, which a
    visible control still fails, and to assert a value directly. No draft fix turns a count
    of zero into that check.
  - A draft fix may correct three more slips of a setup call. It may add a documented field
    to a call that was accepted, when a later setup call that uses its answer was refused
    over that field and only the first one documents it. It may write a listed value in the
    letter case of the document. It may give a value that stays the same the key that the
    document knows. The event, a check of an outcome and a call of a page are never reached
    by any of them, and a constant that the case states keeps its key.
  - The atlas also opens plain buttons whose English name says that they open something
    (`New record`, `Edit profile`), in the places of the three that no menu or dialog button
    took, and notes only a dialog. Rows of a table, navigation, filters, implicit form submits and names such
    as Save or Export are left alone. A page in another language gets no such look.
  - When a case speaks of a look or a layout, the author reads how to compare it: less than
    0.5px, less than 0.01 for a ratio, the first font family, and positions for columns.
  - The diagnostic recorder notes whether a page or the spec sent a call. So a page that
    asks who is signed in no longer counts as a refusal only because the spec had signed in
    over the API, unless the spec shares a session between the two.

  A web author reads 3,013 tokens before the cases (2,919 before, at most 3,020 allowed) and
  an API author 2,252 as before, by the estimate of the packet plan for the TokenMart
  profile. The effect on clean stability, on found bugs, on false alarms, on cost and on the
  time of a capture is `[not measured: pending owner approval]`
  (`v2/orchestrator/stage5/draft-guard.ts`, `v2/orchestrator/stage5/doc-bound.ts`,
  `v2/orchestrator/stage5/reach.ts`, `v2/broker/page-structure.ts`,
  `v2/test/stage5-round2.test.ts`,
  `docs/adr/stage5-round2-spa-chained-setup-and-overlays.md`).
- **Bench-only:** three more planted audit defects leave out the event a spec should test.
  They are opt-in (`v2/evals/audit-defects/missing-stimulus.ts`); the default stays the
  twelve of December 2026. Not run against a live auditor yet.
- **Bench-only:** a finished TokenMart kill matrix can be audited, at `$0`.
  `v2/evals/variance-funnel.ts` judges whether the credited kills hold up and places
  every missed bug in one stage, from no rule to a spec that passed with the bug on.
  It also says for each miss whether the cross-family auditor had pointed at a case,
  item or spec of that bug, only at something else in the area, or at nothing.
  `kill-matrix.ts` stores the first error of each kill, and `--confirm-kills <n>`
  repeats every killer with the bug on and off; that number stands beside the kill
  rate and is never part of it. `v2/evals/remeasure-heldout.ts` repeats the matrix of
  finished runs on copies of their workspaces. The table that links a bug to its rules
  and cases (`v2/evals/variance-probes.ts`) is judge-side data that nothing but the
  diagnosis imports (`v2/test/variance-funnel.test.ts`).
- Reports and traceability moved from implicit to generated documents
  (`v2/report.ts`, `v2/prd-analysis.ts`,
  `v2/test/day12-reports-audit-gate.test.ts`).
- The judge and the auditor evaluation are specified and tested with fake
  callers; no live judge call is part of CI (`v2/evals/judge.ts`,
  `v2/evals/calibrate.ts`, `v2/evals/live-judge.ts`,
  `v2/evals/build-calibration-key.ts`,
  `v2/test/day13-judges-calibration.test.ts`,
  `v2/test/day14-live-eval-runners.test.ts`).
- The live evaluation runners are ready but unexecuted: `v2/evals/live-judge.ts`
  builds the area-stratified held-out sample, pins the judge prices, checks the
  USD 6 cap before each call and appends `spend.jsonl`;
  `v2/evals/build-calibration-key.ts` builds the two-label key from a
  `baseline-clean` workspace without touching an answer key;
  `v2/evals/audit-defects/run-live.ts` runs the primary subscription auditor at
  USD 0 cash and the exploratory paid arm at its own USD 2.5 cap. Each runner
  refuses a live call without owner approval and refuses repository outputs.

## Still open (consolidated live runs and Phase 2)

- **Kill-rate variance (project-tracker ticket `#250`).** The 17 of 17 of
  `conflicting-specs-r3` is invalid: 14 of its kills hold up. The served web build
  called a dead address in all six December runs, so the web numbers of the five valid
  runs were too low.
  **Measured (Contribution (b), 25 Dec 2026, `$0`):** repeating the kill matrix on
  copies of the same six December workspaces against a verified web build
  (`--confirm-kills 2`, `bd02a58` + `fcbe04f`) yielded **87/102** (51/60 BE,
  36/42 Web; 87/87 confirmed, 6/6 valid): `flaky-environment` **16, 15, 15 of 17**
  and `conflicting-specs` **15, 12, 14 of 17** (`conflicting-specs-r3` matched the
  exact 14/17 predicted by `variance-funnel.ts`, full breakdown in
  `docs/adr/variance-preflight-diagnosis-2026-12.md`).
  4 of the 6 remaining web misses are `WEB-campaign-error-sticky`. The base design
  documents it (`mock-tools/designs/cart.md` D3), so the miss in
  `flaky-environment-r3` is a genuine one. The other 3 are a gap of the
  `conflicting-specs` overlay, which replaces that file and drops both D3 and the
  example codes of D8 that `BE-campaign-expired-applied` needs. That caps an honest
  score on this scenario mix at **96/102 = 94.1%**. ClearLedger has no such gap: 15 of
  15 seeded bugs trace to its documents.
  **Still open (Contribution (c)):** a new live series against the target in
  `v2/EVAL-PROTOCOL.md` section 7.6 (`[not measured: pending owner approval]`).
  `flaky-environment` and `conflicting-specs` are no longer held out;
  `noisy-tickets` is. The owner approved `test_design.enforce: true` under
  protocol v2 via `v2/profiles/tokenmart-v3.yaml` (`v2/EVAL-PROTOCOL.md` section
  7.7; `init --scenario <name> --profile v2/profiles/tokenmart-v3.yaml`), while
  `v2/profiles/tokenmart.yaml` stays frozen for December 2026 parity.

- **The 95% bar (owner decision of 26 December 2026).** A bug-kill rate below 95% is a
  failure of the product. The auditor comparison (bench-only), the single warning
  round (real), the Stimulus–Outcome Contract with its gates (real) and the bounded audit
  loop with additive-only rework and a fresh final audit (real) and the Schema v3 trigger
  fixes (real) are implemented. Decided and not implemented: ClearLedger as the primary
  ground for the bar (`docs/adr/95pct-detection-loop-and-stimulus-gates.md`).
  `v2/EVAL-PROTOCOL.md` section 7.8 records the bar, both ceilings, and that later runs
  are never pooled with the December 2026 series.
- **Stage 5 in packets (owner decision of 27 December 2026).** The engine runs it when a
  target profile sets `automation.mode: packets`; `area` stays the default, and no bench
  profile sets the field. It is tested end to end without a model, partly with a real HTTP
  server, browser and jail (`v2/test/stage5-track-b1.test.ts`,
  `v2/test/stage5-track-b2.test.ts`). Open: no model has written a packet yet, so cost,
  first-pass rate and kill rate are not measured, and while the generic
  `EngineOptions.ephemeralTargetProvider` option is wired, the **bench-only**
  implementations that start a fresh ClearLedger or TokenMart instance are not
  written yet; without one an accepted case is `verified-shared`. The state `unverified` holds everywhere:
  a role may not write it, Stage 6 leaves the case out, and no policy ends such a run with
  exit code 0. An automation manifest that is unreadable or breaks its schema ends with 3
  (Track B of `docs/adr/stage5-packet-decomposition.md`).
- **The rest of the held-out series.** The primary held-out series ran on the
  frozen commit `e6ab0b0` (6 of 6 runs, 10 and 11 Dec 2026), together with the
  Day 13 judge calibration and planted audit defects; every measured value and
  every recorded deviation (including the judge run without `temperature: 0`)
  is in `docs/eval-report-2026-12.md`. Still open: the secondary
  `noisy-tickets` series (0 of 3 runs, deferred when the OpenCode Go weekly
  quota ran out; report section 6, deviation 4) and the `injection-storm`
  control, which this series did not run.
- **Project-tracker ticket `#203`: MCP Code Mode check.** The broker tools are
  typed MCP tools; the Code Mode compatibility check remains an open follow-up.
- **Project-tracker tickets `#206`–`#208`: Linux follow-ups.** The bwrap and
  container contract lanes are wired in CI; the remaining Linux operational
  follow-ups and the runner's localhost stack ports are tracked there.
- **Phase 2 execution surface adapters.** The target profile contract now
  exists in `v2/profile.ts` with the built-in TokenMart facts in
  `v2/profiles/tokenmart.yaml` (`TargetProfile` `harness.prompt_facts`; owner
  decision 21 Dec 2026, byte-for-byte prompt parity in
  `v2/test/profile-tokenmart-parity.test.ts`), and the profile drives the
  prompt target-app lines and the API-statement, ticket-key and route patterns
  in `v2/orchestrator/gates.ts`. The runner, AST mapper, aria provider and
  repair-proposal surface patterns are still coupled to Playwright, so the
  full replaceable execution surface adapter is Phase 2 work and not solved
  today; documented in `docs/adr/tool-agnostic-qa-core-and-surface-adapters.md`
  and `docs/adr/v1-productization-profile-skill-providers.md`.
- **Live evidence for the newer paths.** No live model run through a native
  provider adapter, on a project without test ids or against a real remote
  environment is recorded here; each needs owner approval.
- **ClearLedger detection score (bench-only).** Not measured: `--mode specs` has run
  only with the synthetic specs of its test, never on a workspace that the team
  produced. `signInAs` in `demo-app/qa/support.ts` is now scoped to
  `#login-form` (verified in `v2/test/clearledger-kill-matrix.test.ts`), removing
  the previous hidden-registration-form label collision.
- **Onboarding roadmap.** Phases 0, 1a, 1b, 1c, 1d, 2, 3, 4a, 4b and 4c of
  `docs/adr/startup-onboarding-roadmap.md` are implemented. Phase 5 (more
  surfaces) is deferred. Signed-in capture, the discovery crawl, `perf-profile`,
  `perf-synth --verify` and `perf-run` have run only against applications on
  `127.0.0.1` (a remote staging environment is `[unverified]`), and the
  live-baseline comparison only with a fake comparer. k6 has run in the macOS jail
  only; in the Linux jails it is `[unverified]`.
- **Linux local parity.** The 8 Linux backend cases in
  `v2/test/jail-contract.test.ts` are skipped on macOS. CI has a separate Linux
  job; a local Linux run is not part of this baseline.

## Tests and CI

Run the complete project test suite with `npm test`; for live test counts, use
the test runner output. Run the no-model CI checks with:

```sh
./scripts/ci.sh
```

The CI script type-checks `v2/`, runs the project tests, checks the generated
role contracts and the threat-model matrix, runs the privacy check, and runs the
local benchmark checker when that optional tool is installed. At the current
checkout the result is 0 fail, 0 todo; on macOS with k6 installed the only skips
are the 8 Linux backend cases. Without k6, which the CI workflow does not install,
the 7 tests with a real k6 in `v2/test/perf-synth-phase4b.test.ts` and the 4 in
`v2/test/perf-run-phase4c.test.ts` are skipped too, and on Linux also the 5 with a
stand-in for k6 (2 and 3). The command prints the exact test count.

The CI workflow also runs ClearLedger's own tests and the validity check of all 15
seeded bugs (bench-only, no model call):

```sh
node v2/evals/clearledger/kill-matrix.ts --mode validity --out-dir <dir outside the repository>
```

## Deterministically enforced today

- The manifest requires per-role billing, positive run/token/turn caps, reads
  scopes, and named deterministic gates.
- The engine checkpoints atomically and checks caps before and after each
  attempt, pausing with `paused_budget` before the next attempt. An in-flight
  attempt, or an already-started concurrent shard, may exceed a cap by up to one
  attempt. USD caps count only `api-capped` roles, and token caps exclude
  `cacheReadTokens`. Completed work resumes without re-running it.
- Role outputs are schema-validated by deterministic gates with bounded retries.
- Writes, Bash, API-key stripping, workspace isolation, per-shard reads, archive
  redaction and the cross-model auditor invariant are checked in code.
- CI checks `CONTRACTS.md` and `THREAT-MODEL.md` byte-for-byte and makes no model
  calls.
