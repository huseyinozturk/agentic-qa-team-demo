# Real-world adoption decisions

This file records the owner's decisions on how the agentic QA team works inside
a real company's delivery process: what triggers it, which suite runs when, what
can block a merge, how test data is handled, and where the bench ends and real
use begins. It is a project record, not any model's memory: every model and
agent working in this repository reads it and adds to it here.

The bench exists to test the QA team, so some of its choices exist only for
measurement. Every mechanism is labelled **bench-only** (built to measure the
team) or **real** (how the team works at a company). Section 2 lists the
current bench-only mechanisms and their real counterparts.

Decided with the owner on 2026-12-10, after a CTO-style question review of the
v2 architecture ([architecture](architecture-v2.md), [baseline](../v2/BASELINE.md)).

## 1. Decisions (real)

### General-market product discipline (never overfit to bench targets)
Decided with the owner on 2026-12-27:
- Entologiq is built to go to market as a general-purpose autonomous QA platform
  for arbitrary customer applications — **never** bend core architecture to fit
  TokenMart or ClearLedger quirks.
- TokenMart and ClearLedger are **bench-only** reference targets used to measure
  and stress-test the platform. Every core mechanism (orchestration, context and
  token budgeting, surface reconnaissance, verification, anti-self-healing
  repair, and reporting) must work cleanly across unknown customer stacks:
  diverse UI frameworks and routing styles (hash, path, SSR, SPA), diverse auth
  mechanisms, shared staging environments with no reset or ephemeral-instance
  hook, and both small-context (32k–128k) and large-context models.
- Keep benchmark-specific parity strictly isolated behind target profiles and
  explicit **bench-only** adapters; never leak bench assumptions into the core
  **real** pipeline.

### Triggers
- No change that affects product behaviour happens without a reason. It comes
  with a ticket, a document change or an equivalent work item, and the Watcher
  already watches those sources. There is no "code-only" trigger path.
- A pull request names its ticket (branch name or title). The execution loop
  uses that link to find the flows the ticket touches. A pull request without a
  ticket is flagged.

### Two loops
- **Authoring loop** (Watcher → Strategist → Analyst → Testability →
  Automation): runs when a ticket or document changes, off the pull request's
  critical path. Its result is specs proposed to the application repository.
- **Execution loop** (run, evidence, triage): runs on repository events. It runs
  existing specs without model calls; agents wake only when a test fails
  (triage drafts, repair proposals).
- Both loops are available as stage-limited CLI runs: `--loop authoring` stops
  after Stage 5 and `--loop execution` starts at Stage 6 (`execution..verify`);
  the first `--loop execution` run after authoring runs the area `auditor`
  shards on the new specs, while subsequent green runs on unchanged specs and
  cases reuse those checkpoints with zero model calls (use `--only execution`
  to run specs alone with zero model calls). Any single stage or role can be
  bounded with `--only`, `--from` and `--to` on `run` and `resume`
  (`v2/orchestrator/stages.ts`).
- This split is the standard for most projects.

### Roles are modular
- Every role can be called on its own. Example: call only the Strategist and the
  Analyst to analyse a document and read the cases now, then turn them into
  scripts a week later.
- One role starting never forces the others to run. A role's output is a
  deliverable in its own right, not only the next stage's input.
- The CLI exposes these selectors through `--only <stage-or-role>`,
  `--from <stage>` and `--to <stage>`; `--only automation-api` and
  `--only automation-web` restrict Stage 5 to one automation role, while plain
  `automation` runs both. A range that continues past Stage 5 needs both
  automation roles, so one automation role is accepted only in a range that
  ends at Stage 5.
- Output contracts stay as strict as they are today.
- A role that consumes an older output first checks that its sources have not
  changed since. Stale inputs are reported, never used silently. A run that
  starts after the Watcher checks, for each skipped stage, the jobs the current
  inputs need (a record left by an area the strategy no longer has is
  ignored): the job finished, its output file exists, its recorded source
  hashes (`sourceHashes` over `sourceContextFiles`) still match, the Analyst
  and Automation input hashes still match the approved strategy and the
  flow-verification decisions their prompts carry, and triage, repair, the
  triage audit and the post-flow testability pass ran for the current
  execution. A symlink or special file anywhere in a source directory counts
  as a change. A run that skips Stage 6 Execution also verifies the execution
  checkpoint against the current spec, flag and application-build hashes and
  its failing evidence packets. Stale inputs or missing prerequisites stop the
  run before any model turn or stage change with `staleInputs` reports.

### Suites
| Event | Suite |
|---|---|
| Merge to the test environment | Smoke + the tests of the flows the ticket touches (a basket change runs add, edit and delete basket) |
| Nightly | Full regression (first choice; project and cost may change it) |
| Release candidate | Hard gate |

About 90% of cases are expected to belong to a flow, so flow membership is the
basis of suite selection.

### Visual ("human-eye") testing
Decided with the owner on 2026-12-17 ([visual testing](adr/visual-human-eye-testing.md)):
- Visual testing is a **standalone, opt-in module** driven by design references
  under `inputs/visual-refs/` (reference PNG + route/viewport/optional masks).
  If a project declares no screens, visual testing does not run (`$0`). A screen
  whose design is outdated or missing says so in `screens.json` version 2
  (`design_status`); it still gets the `$0` checks.
- It keeps the 9-role functional pipeline, `TestCase.type`, AST mapping, and
  `$0` green functional runs completely untouched.
- It can run in two ways: **standalone** (`visual-check`) or as an **optional
  step** of a suite run (`--with-visual`, e.g. nightly or release).
- It follows three simple steps:
  1. **Capture (`$0`):** open each declared route in Playwright, apply
     optional masks, save live PNGs to `work/visual-evidence/`, and run three
     basic checks (broken images, horizontal overflow, blank page). Version 2
     screens also report console errors and 5xx responses.
  2. **Compare (Vision LLM):** compare reference design PNG vs live PNG side by
     side with a budget-capped, cross-family multimodal model behind a
     deterministic output gate (`visual-check --compare`; opt-in, with `$0`
     identical-image and pluggable perceptual pre-filters; an external
     provider needs `--allow-external-visual-compare`). An outdated design is
     never compared: such a screen uses a live baseline that a person approved,
     or the comparison skips it.
  3. **Report (Human decision):** produce a side-by-side advisory report for
     human review; never edits code, tests, or baselines, and never overrides a
     functional failure.

### Gates and human decisions
- Exit-code contract: `0` green, `1` real failure, `2` waiting for a human
  decision, `3` infrastructure problem or paused run. The CI system turns a
  non-zero code into a red required check, and branch protection blocks the
  merge. The contract is implemented in `v2/exit-codes.ts` and wired into
  `v2/cli.ts` (`run` and `resume` accept `--block-on-decision all|smoke-only`,
  defaulting to `all`). A pipeline or gate failure exits `1` directly; when
  several run outcomes apply, a paused or infrastructure problem wins (`3`),
  then a blocking decision (`2`), then a failing test (`1`).
- An open onboarding question (a gap in the documents that only the owner can
  close) does not stop a pull request, nightly or regression run. A release
  waits for every one of them with exit `2`. Questions that cannot be read are
  an infrastructure problem and stop a release with exit `3`.
- How hard a pending decision blocks depends on how much of a blocker the case
  is. A pending decision tied to smoke stops the pipeline. Beyond that, blocking
  is a per-project policy, not a fixed rule.
- Decisions reach people where they already work (pull request checks, chat,
  tracker), and a decision resumes the waiting run.

### CI system
- The core stays CI-agnostic: one CLI command, the exit-code contract, a
  JUnit-style report and a pull request comment. Each CI system (GitHub Actions,
  GitLab CI, Jenkins, Azure DevOps) gets a thin adapter.
- The authoring loop does not have to run inside CI. It runs on a long-lived QA
  host next to the Watcher, the broker and the sandbox.

### Specs
- Approved specs live in the application repository, versioned with the code
  they test and reviewed like code.

### Test data
Test data is a data-management topic (fixtures). It comes in three kinds:
- **Reusable:** set up once and never changed by tests (catalog, fixed users).
- **Ephemeral:** created when a test starts and removed when it ends (a basket
  item, a one-time coupon).
- **Created and kept:** created when a test starts and used by later cases (a new
  account, an order that a refund flow uses).

Which data a case needs, and of which kind, is decided after the cases are
written, project by project. The environment is reset only where a case truly
needs a clean state; cases inside a flow share state. Presentations state that
this has been considered, even though the concrete answer is project-specific.

### People in the loop
- The team is never left unattended. Depending on team size, people keep
  checking cases with the Analyst: do we test this, do we expect this result?
- A continuous, exploratory-style case-suggestion flow: the Analyst keeps
  proposing cases, and people accept or reject them.
- Unchanged: no self-healing. Test-script and environment repairs are proposals
  a person approves ([repair proposals](adr/repair-proposals-owner-approved.md)).

### Quality thresholds
- Consistency (pass^k: the same input k times, a success only if all k are
  right) and the false bug-draft rate are aimed high. A low first measurement is
  a problem to find and fix, not a reason to stop a pilot.

### Cost and model policy
- No fixed cost figure is promised, and whether cost is presented at all is
  open. The owner's view: roles on subscription quotas keep even large projects
  cheap; the peak is onboarding onto a large, ongoing project.
- AI-model usage follows each project's and company's own policy. No provider is
  mandatory: OpenCode is one adapter, and the native adapters in
  `v2/adapters/native/` call Anthropic, OpenAI, Gemini or any OpenAI-compatible
  endpoint with the company's own key, one model choice per role in the target
  profile. The team must run securely under whatever policy the company sets.

## 2. Bench-only mechanisms and their real counterparts

| Bench-only mechanism | Why the bench has it | Real counterpart |
|---|---|---|
| A run starts from a scenario and a clock (`v2/cli.ts init --scenario`) | Repeatable measurement | The Watcher follows the live tracker and documents |
| The workspace must sit outside the repository (`assertOutsideRepo`, `v2/orchestrator/workspace.ts`) | Keeps agents away from scenario and answer files in the repository | Specs go to the application repository through a pull request: `v2/spec-publish.ts` and `publish-specs` publish approved, lint-clean specs into the target repository branch with local commits and a PR proposal while the agent workspace stays outside the repository |
| One spec per case, backend data reset before every spec (`runner/src/webrun.ts`) | Each case is scored on its own | Flow-based specs and per-project test data (section 1): cases declare `data_kind` and `needs_clean_state` in the schema, post-authoring `inputs/test-data.json` assigns or overrides them, and `--reset-policy flow-aware` (with `--reset-plan`) resets only where needed while cases in one flow share state |
| Bench runs default to the full regression suite (`--suite regression`; `v2/orchestrator/suite-selection.ts`, `v2/orchestrator/runner.ts`) | Every bench run measures the same thing | `--suite` (`regression`, `smoke`, `merge`, `nightly` or `release`) selects the suite per event: merge runs smoke plus flows touched by the linked ticket/PR, nightly and the default run full regression, release is a hard gate (`v2/exit-codes.ts`) |
| The target app never changes, so bench runs pass no build identifier and the Stage 6 checkpoint's `appBuildHash` stays constant (`hashAppBuildInputs` in `v2/orchestrator/engine.ts`) | The app is frozen | CI names the deployed build with `--app-build` or `QA_APP_BUILD` (optionally `inputs/app-build.json`, or the engine's `appBuildProvider` option); a changed build reruns Stage 6 |
| Requirements are read only from tagged lines such as `§1.2` (`extractStatementInventory`) | We wrote and tagged the sources | `v2/requirements-intake.ts`, `extractStatementInventory` intake modes and `intake-requirements` extract free-text documents, designs and real-world tickets (including untagged acceptance criteria and descriptions), with deterministic statement IDs, provenance, redaction and fail-closed workspace intake |
| The Decision Inbox is a local JSON file (`v2/inbox.ts`) | One person, one machine | `v2/decision-delivery.ts` renders pending decisions for a pull request check, chat or tracker (the `deliver-decisions` CLI writes them with the file connector; integrations post them with the webhook connector), records receipts in an idempotent ledger, ingests `/qa decide` comments or structured events, and resumes the waiting run with `ingest-decision --resume` or `decide --resume` |
| The runner reaches only loopback by default | Everything runs on one machine | `--allow-remote-target` lets the runner reach an HTTPS test environment whose host the target profile lists in `target.allow_hosts`, through a proxy created for the run (`v2/orchestrator/target-egress.ts`); plain HTTP and unlisted hosts are refused. `visual-check`, `discover`, `perf-profile` and `perf-synth` take the same flag |
| A signed-in page snapshot is the bench app's own sign-in: a new customer with a one-time code from a local mailbox (`v2/broker/aria-worker.ts`) | The bench app creates its own accounts | The target profile's `auth` section and test accounts from environment variables: `aria_snapshot` and `screens.json` take an `actor` (`v2/orchestrator/capture-session.ts`) |
| Messy onboarding fixture (`v2/test/fixtures/onboarding-messy/`: no test ids, untagged prose, an outdated design note, thin tickets; documents only, no running app) | Tests the first day at a new customer at `$0` | The customer's own documents and application, following the [onboarding roadmap](adr/startup-onboarding-roadmap.md) |
| `--auto-accept-strategy` | Unattended bench runs | None; a person approves the strategy |
| Seeded bugs, kill matrix, answer key | Measuring the team | None; these are measurement tools |
| Planted visual-defect fixtures (`v2/evals/visual-defects/`, HTML rendered at runtime; only deterministic fake runs so far, live calibration pending owner approval) | Measuring visual catch rate and false-positive rate | Standalone design-driven visual module (`inputs/visual-refs/`, `visual-check` / `--with-visual`, side-by-side design vs live comparison; [visual testing](adr/visual-human-eye-testing.md)) |
| End-to-end visual bench (`v2/evals/visual-bench/`: a local TokenMart Golden Design server on `127.0.0.1`, ten toggleable planted defects in six fixed scenarios, the jailed capture and both steps; Step 2 only on the deterministic fake comparer so far, live Step 2 detection pending owner approval) | Measuring the whole visual path end to end: exact Step 1 counts per screen, the `$0` identical skip, and Step 2 catch, false-positive and injection-resistance rates on screens whose Step 1 is clean | The same `visual-check` run against the team's real app and its design exports; nothing in the real path toggles defects or exposes a state route |

**Real, kept as is:** nine narrow roles with strict output contracts; handoffs as
a file plus a deterministic gate; human gates (strategy approval, findings
inbox) with a configurable blocking policy; no self-healing; an Auditor from a
different model family than the spec writers; isolated reruns of failing tests
with evidence packets and an intermittent class; every case names its source; a
sandbox and broker (their form may change per company).

## 3. Gaps in the current code

These are what the decisions above need. An entry marked **Closed** is
implemented; the others say what is still missing. The order of the remaining
work for a new customer (thin documents, outdated designs, no performance
tests, no test ids) is decided in the
[onboarding roadmap](adr/startup-onboarding-roadmap.md).

- **Closed — Stage-limited runs:** `v2/orchestrator/stages.ts` defines the
  ordered stages, role aliases (`--only`, `--from`, `--to`), the
  `--loop authoring|execution` presets and fail-closed range validation;
  `v2/cli.ts` forwards them to `v2/orchestrator/engine.ts` on `run` and
  `resume`. A run that stops before Stage 9 returns `completed` at its matching
  pipeline stage and exits `0` (`stage_range_completed`), or `1` when it
  stopped at or after Stage 6 with failing tests. Skipping earlier stages
  checks each skipped job the current inputs need (finished, output present,
  source hashes, prompt input hash, execution id), and skipping Stage 6
  Execution also compares the current specs, flags, application build and
  failing evidence packets with the execution checkpoint. Stale inputs or
  missing prerequisites stop the run before any model call with `staleInputs`
  reports and exit code `3` (`stale_inputs`). A full run that reuses a
  checkpoint records its source hashes, so an older workspace becomes usable
  for stage-limited runs after one full run.
- **Closed — Suite selection:** Cases carry an optional lowercase kebab-case
  `flow` tag validated in `v2/schemas.ts`. `v2/orchestrator/suite-selection.ts`
  validates `--suite regression|smoke|merge|nightly|release` (default
  `regression`) and the merge-only selectors `--flow`, `--ticket` and
  `--pr-ref` (rejected on any other suite; `--pr-ref` also rejects control,
  invisible-formatting and non-ASCII space characters, as `--app-build` does).
  `merge` runs ready smoke cases plus every ready case whose flow is touched by
  a linked ticket or requested via `--flow`, plus any flowless ready case
  directly linked to a matched ticket. A linked ticket is an explicit `--ticket`
  or a key found in the PR branch/title; a PR key counts only for a project key
  the cases, workspace tracker tickets or explicit tickets use, matched
  case-insensitively (`feat/shop-12-basket` and `feat/shop-12_basket` link
  `SHOP-12`, while `UTF-8` or `SHA-256` link nothing). `merge` warns when a
  ticket matches no case or no ready case, or an explicit flow matches no ready
  case, and flags a merge run with no linked ticket or flow
  (`missingTicketLink`) while running smoke; `smoke` runs only ready smoke
  cases. A subset suite (`smoke`, `merge`) keeps only cases whose spec exists
  under `e2e/web/` and warns about each ready case left out (automation state
  `not-in-app` or `not-automated`, which the full suite does not run either);
  it fails closed when no runnable ready case is left. `run` and `resume` print
  this run's selection and every warning. `regression` and `nightly` run the
  full regression suite; `release` runs the full suite as a hard gate
  (`hardGate`): `--suite release`, or an execution summary that records the
  gate, forces decision policy `all` in `v2/exit-codes.ts` even under
  `--block-on-decision smoke-only`, and the CLI prints that override. Stage 6
  records the mode, selected cases and flows, `hardGate`, `missingTicketLink`
  and `suiteSelectionHash` in `state.executionSummary` (`status` prints them);
  the execution checkpoint is reused only while that hash matches (a legacy
  summary missing the hash is accepted only for `regression`), a skipped Stage
  6 reports `suite-selection` staleness, and a repair approval preserves the
  suite fields. `resume` does not inherit the suite flags of the paused run:
  like the build identifier (`--app-build` or `QA_APP_BUILD`), they are passed
  again, and a different selection reruns Stage 6. `runner/src/webrun.ts`
  accepts `--cases <id1,id2,...>` to run every spec carrying each listed id in
  the given order, mutually exclusive with `--suite` and `--flow`;
  `executeLiveWebSuite` refuses an empty list and a batch whose records differ
  from the selected cases.
- **Closed — Exit codes:** `v2/exit-codes.ts` resolves the exit-code contract
  and `v2/cli.ts` returns it for `run` and `resume`, with
  `--block-on-decision all|smoke-only` selecting the per-project
  decision-blocking policy. Under `smoke-only`, strategy decisions always block
  and a pending findings decision lets the run through only when every reference
  it carries (case, item, spec, area, draft, clarification or source) resolves
  cleanly to known non-smoke metadata; a smoke reference, an unresolved
  reference, or an unreadable strategy, case, triage or inbox file blocks. A
  failing test still exits `1` unless an actionable non-blocking
  pending decision (not an `audit-flag` or `stopped-by-checks` repair) covers
  it. In a `semantic-first` project a well-formed pending `testid-request` is
  testability debt: it blocks under neither policy and covers no failing test,
  while a malformed one, or any without a readable target profile, still blocks.
  A broken invocation or thrown infrastructure error exits `3`, never `2`.
  A case with the state `unverified` (its test never passed its own checks) turns
  every `0` into `1` (`unverified_cases`) under both policies. An automation
  manifest that cannot be read or breaks its schema makes every result `3`
  (`automation_manifests_unreadable`), also a pending decision or a failing test,
  because nobody knows what it hides.
- **Closed — Run identity:** Stage 6 computes `appBuildHash` with
  `hashAppBuildInputs` over the validated `appBuild` identifier (`--app-build`
  or `QA_APP_BUILD` on `run`/`resume`; control, invisible formatting and
  line-separator characters are refused), the raw bytes of an optional
  `inputs/app-build.json` (it must be a regular UTF-8 JSON file; a symlink in
  any path segment, a non-regular file or corrupt content fails the run) and
  canonicalized `appBuildProvider` output. The identifier and the file are
  checked when the run starts, before any model turn. A checkpoint is reused
  only when `appBuildHash`, `specHash` and `flagsHash` match and the stored
  hash is non-empty, so a legacy summary without `appBuildHash` is never
  reused. A resume must name the same build: an omitted build is a different
  identity, never assumed to be the earlier one. A changed build runs a new
  `executionId`, clears old evidence and reopens `executionId`-keyed jobs
  while unchanged area jobs stay cached. `run`/`resume` print the build they
  were given and `status` prints the build of the last Stage 6 execution. A
  repair approval preserves `appBuild` and `appBuildHash`, so a resume on the
  same build reuses the single-case rerun while a new build, or a changed
  `inputs/app-build.json`, reruns the full suite.
- **Closed — Decision delivery (real):** `v2/decision-delivery.ts` builds a
  deterministic notification from the run state and `inspectPendingDecisions`
  in `v2/exit-codes.ts` (the pure fail-closed classification shared with the
  exit-code contract) and renders it for a pull request check, chat or tracker
  comment. Building it fails closed: a corrupt, unreadable or symlinked inbox,
  state or metadata, a workspace with no control directory, or a run state
  that awaits a strategy or findings decision the inbox does not hold is an
  error, never a green "no pending decisions"; a rejected strategy is shown as
  action required. Untrusted titles and summaries are redacted and stripped to
  one line; Markdown output escapes table pipes, HTML, emphasis and link or
  image brackets, and chat output escapes `&`, `<` and `>`. The content hash
  covers every item's payload but not the local workspace path. The
  `deliver-decisions` CLI uses the file connector, which writes
  `<channel>.json` and `<channel>.md` atomically. The webhook connector
  (`createWebhookDeliveryConnector`, for integrations) accepts only HTTPS or
  loopback HTTP (`127.0.0.1`, `localhost`, `::1`) without embedded URL
  credentials, refuses redirects, and keeps header values and the URL's path
  and query out of receipts, the ledger and errors (the receipt target is the
  origin plus a digest). Deliveries are recorded in the idempotent ledger
  `<controlDir>/decision-deliveries.json`: a delivery is skipped only when the
  latest successful delivery to the same channel and target has the same
  `contentHash`, unless `--force` is passed. On the inbound side,
  `parseDecisionCommand` accepts a single-line
  `/qa decide <id> approve|reject [rationale]` command, ignores other `/qa`
  subcommands, and rejects multiline text or control, bidi, zero-width and
  non-ASCII space characters; `parseInboundDecisionEvent` validates
  structured events from `pr`, `chat`, `tracker` or `cli`. An `--event` or
  `--file` document must be a regular file (no symlink or FIFO) of at most
  1 MiB, and `--event` refuses the flags it would otherwise ignore.
  `applyDecisionAndResume` loads the inbox and ledger fail-closed (and, with
  resume, the run state before anything changes), refuses to overwrite an
  already decided or superseded item, validates an edited payload (a plain
  object; an edited strategy must pass the strategy schema), routes repair
  proposals through the same D3 hash verification, single-case rerun and
  `reopenRepairTransition` as `decide`, and records the event atomically. A
  duplicate `eventId` never changes the inbox or resumes a second time; with
  resume it reports the run's current status (`2` while a blocker remains,
  the resolved code of a finished or waiting run, otherwise `3`). With resume
  enabled, a rejected strategy never resumes; remaining blocking decisions
  hold the run at exit code `2` under the requested policy (including
  `smoke-only` and the release hard gate recorded in the execution summary);
  unreadable metadata after the decision holds it at `3`; and deciding the
  last blocker resumes the pipeline and resolves the exit code through
  `resolvePipelineExitCode`. The commands are `deliver-decisions`,
  `ingest-decision` and `decide --resume`; a resume must be given the same
  suite and build flags as the original run, as with `resume`.
- **Closed — Specs in the application repository (real):** `v2/spec-publish.ts`
  plans and publishes approved specs from the workspace into the application
  repository, and `v2/cli.ts publish-specs` exposes it with exit codes `0`
  (success, including `--dry-run`), `2` (blocked by a pending human decision)
  and `3` (invalid input, lint, symlink, git or infrastructure error).
  Planning is fail-closed. The workspace, control directory and target
  repository must be real non-symlink directories that do not overlap, and
  `--out` must not overlap the target repository or the workspace.
  `decisions.json` is read without being created and must hold an `approved`
  or `edited` strategy. `work/cases/*.json` and `work/automation/*.json` must
  be regular, non-symlink files passing their schemas. Agent-written
  automation output counts only when the orchestrator accepted it: its
  `state.json` job (`automation-web:<area>` or `automation-api:<area>`) is
  `done` with the same output path and `outputHash`, so a failed, running or
  paused job, or an output edited afterwards, is refused. Only `verified`
  entries are candidates, and only with the automation gate's spec path
  (`e2e/web/<kebab>.spec.ts`, where both automation roles write). A candidate's
  case must be a `ready` case of the same area whose spec header names it;
  another automation entry for the same spec or case, or a failed result in
  the latest execution (`executionSummary.caseOutcomes`), is refused; and
  every candidate passes `lintSpecFile` scoped to its own case. A pending
  `audit-flag` (targeting the spec, case, item or area, a helper or harness
  file, a finding, or an unparseable reference), a pending `repair-proposal`
  for the case or spec, and any other pending decision whose
  `failing_cases` or `blocks_cases` names the case block publication instead
  of silently dropping or publishing a tainted spec. The one exception is a
  well-formed `testid-request` in a `semantic-first` project, where a missing
  test id is testability debt. `--require-verified`
  additionally requires a valid, regular `<controlDir>/verify-stamp.json`
  matching the current work artifacts and an execution spec hash
  (`hashSpecInputs`) equal to the current specs. Candidates are filtered with
  `--case` and `--area` (fail-closed when a requested id matches no eligible
  spec) and diffed against the target as `add`, `update` or `unchanged` with
  SHA-256 digests. `SpecPullRequestProposal` carries a single-line title (only
  plain ticket keys), branch and base branch metadata, a deterministic
  summary, an escaped Markdown body (spec table, case IDs, flows, linked
  tickets, cited requirement sources, digests and a human-review note) and a
  canonical content hash. Flags that would be ignored are refused: `--commit`
  with `--dry-run` or `--no-git`, and `--branch`, `--base-branch`,
  `--allow-dirty`, `--allow-existing-branch` or `--allow-default-branch` with
  `--no-git`. Apply mode (git unless `--no-git`) clears git variables that
  redirect the repository (`GIT_DIR`, `GIT_WORK_TREE`, `GIT_INDEX_FILE` and
  similar), accepts a folder inside a larger repository but refuses a workspace,
  control directory or `--out` directory inside that repository and an unborn
  `HEAD`, requires a clean worktree unless `--allow-dirty` (and always refuses
  dirty, staged or untracked changes on target spec paths themselves), refuses
  an existing branch unless `--allow-existing-branch` (which must then contain
  `--base-branch`) and default branches `main`/`master`/`HEAD` unless
  `--allow-default-branch`, creates or switches to the branch, re-plans against
  that checkout (diffing the PR proposal against `--base-branch` when given),
  writes only the approved spec files atomically without following symlinks, and
  with `--commit` stages and commits only those paths locally
  (`git commit -- <paths>`, so changes staged earlier stay uncommitted); a
  failure after the switch names the branch and the files written. Nothing is
  ever pushed. It writes `pr-proposal.json` and `pr-proposal.md` atomically
  under `<controlDir>/spec-publications/<slug>/` (or `--out`), calls an
  optional pluggable `PullRequestConnector` (its receipt is reduced to the
  documented fields; a connector failure is recorded with the publication),
  and records the publication atomically in the fail-closed ledger
  `<controlDir>/spec-publications.json`. `assertOutsideRepo` remains in force
  for agent workspace isolation: agents never see the repository's scenario or
  answer files, while the orchestrator publishes approved specs to the
  application repository.
- **Closed — Test data:** `v2/schemas.ts` exports `TEST_DATA_KINDS`
  (`reusable`, `ephemeral`, `created-and-kept`) and validates the optional
  `TestCase.data_kind` and `TestCase.needs_clean_state` fields; cases that omit
  both remain valid. After the cases are written, a project-level
  `inputs/test-data.json` (`{ version: 1, reset_policy?, cases? }`) assigns or
  overrides a case's `data_kind` and `needs_clean_state` without editing
  `work/cases/*.json`; it is read fail-closed (symlink in any segment,
  non-regular file, over 256 KiB, invalid UTF-8 or JSON, unknown keys, invalid
  values and prototype keys are refused) and validated at startup before any
  model turn. `v2/orchestrator/test-data.ts` plans resets with `planSpecResets`:
  `per-spec` resets before every spec; `flow-aware` starts a batch with one
  reset, skips resets for consecutive specs in the same flow (they share state)
  and for clean state reused after `reusable` or `ephemeral` cases, forces a
  reset for `needs_clean_state`, and fails closed with a reset after
  `created-and-kept` or unclassified cases when the flow changes.
  `resolveWorkspaceTestDataPlan` merges the case fields with the config
  overrides, predicts the runner's spec sequence (code-unit file order, every
  spec of a duplicated case id, `--cases` order for a selected suite) and
  computes a canonical SHA-256 `resetPlanHash` over the effective policy, the
  raw config hash (or `none`) and the predicted decisions; config case ids that
  match no case are reported and the CLI warns about them. Stage 6 records
  `resetPolicy` and `resetPlanHash` in `state.executionSummary`, reuses the
  checkpoint only while the hash matches (a legacy summary missing the hash is
  accepted only for `per-spec` with no config), reports
  `test-data-reset-plan` staleness on a skipped Stage 6, and a repair approval
  preserves both fields. `runner/src/webrun.ts` accepts `--reset-policy
  per-spec|flow-aware` and an optional strict `--reset-plan <file.json>`
  (`{ version: 1, policy, cases: [{ caseId, flow?, dataKind?,
  needsCleanState? }] }`, at most 256 KiB; a symlinked or non-regular file is refused;
  unknown or duplicate entries, precomputed decisions, a policy that differs
  from `--reset-policy` and missing batch cases fail closed with exit `2`). The
  plan carries each case's attributes, not decisions: the runner plans the
  resets itself over the specs it actually runs, so the first executed spec
  always resets, and a plan's attributes replace any spec header comments
  (`// flow:`, `// data-kind:`, `// needs-clean-state:`, read only when no plan
  is given). After a failed spec the next spec resets unless it continues the
  same flow. The engine writes the plan into a private temporary folder that
  the runner jail may only read. The runner skips the backend reset when
  `resetBefore` is false, still restores service URLs and integration modes
  around each spec, and records `resetBefore`, `resetReason` (and `dataKind`
  when present) on every `RunRecord` in live and recorded modes.
  `v2/cli.ts` wires `--reset-policy` through `run`, `resume`, `decide --resume`
  and `ingest-decision --resume` (without `--resume` it is refused as a
  resume-only flag), prints the planned flow-aware resets, and `status` prints
  the recorded policy.
- **Closed — Case suggestions (real):** `v2/case-suggestions.ts` implements
  the standalone exploratory Analyst flow outside the pipeline (no Watcher,
  Strategist or Automation stage is required). It runs the `analyst` role with
  its tools, MCP tools and `reads:` unchanged and its `writes:` scoped strictly
  to `work/case-suggestions/<area>.json`, so the suggestion job can never
  overwrite `work/cases/<area>.json`; the OpenCode adapter starts the job's own
  broker as for any role with MCP tools. The workspace inputs
  (`inputs/statement-inventory.json` and `inputs/tracker/all-tickets.json`,
  both required as in the pipeline), every `work/cases/*.json` file and the
  suggestion ledger are read fail-closed (a missing input, a symlink in any
  segment, corrupt JSON, an invalid schema or an area/file-name mismatch
  refuses before any model turn). A deterministic prompt carries the optional
  focus, source IDs, ticket keys, max case count, the area's existing cases
  and rules, and prior decisions (including rejected rationales) and asks for
  a strict `AreaCasesOutput`. Any stale output file is deleted before each
  attempt; the adapter output is accepted from `parsed` or read fail-closed
  from `work/case-suggestions/<area>.json`, with bounded retries. The gate
  `checkCaseSuggestionsGate` runs the pipeline's `checkAreaCasesGate` without
  strategy groups (schema, v2 statement parts, every cited statement or ticket
  known, every rule covered) and adds the suggestion checks: matching area,
  the `maxCases` cap, known case ticket keys, no `Clarification C<n>` citation
  (clarifications are not carried into a promoted case), every case covering
  at least one rule and storable on its own, and no redefinition of a rule
  already defined for the area. The broker's `validate_output` runs this exact
  gate for a suggestion job from parameters pinned in broker memory.
  Suggestions are stored in the dedicated fail-closed ledger
  `<controlDir>/case-suggestions.json` (2 MiB cap, strict UTF-8, schema and
  prototype-key checks, atomic write) rather than the Decision Inbox, so a
  pending exploratory suggestion never makes CI exit `2` and Stage 9
  `supersedeStaleFindings` never wipes it. A suggestion carries a canonical
  SHA-256 digest over its case and covered rules (`Object.create(null)` for
  `__proto__` safety). Candidates whose case id already exists in any
  `work/cases/*.json` file, duplicate pending/accepted/edited suggestions, and
  previously rejected suggestions (matched by case id or digest) are skipped;
  the rejected rationale is included in the next Analyst prompt, and
  `--reopen` returns a rejected suggestion of the same area to `pending` with
  its decision fields cleared (a rejected suggestion of another area is never
  moved). `decideCaseSuggestion` records a human reject, accept or edit: an
  edit is validated against the schema and the same citation checks, and
  checked for id collisions across the ledger and every area file, before any
  mutation; accepting or editing promotes the case and its rules atomically
  into `work/cases/<area>.json` (creating a valid file when absent, skipping
  identical existing rules, failing closed on a conflicting rule definition, a
  symlink/corrupt file or a case id used in any area, validating the merged
  output before writing). A completed `analyst:<area>` job's `outputHash` in
  `state.json` is updated so a later `--from automation` run sees the promoted
  case, but only when the recorded hash still matches the current cases file;
  a file changed after the analyst ran is refused, never re-blessed. Promotion
  removes the verify stamp. The cases file, the run state and the ledger are
  written in that order and a failed later write restores the earlier ones,
  so the suggestion stays pending. `--no-promote` leaves `work/cases/`
  untouched and is refused with `--status rejected`. The CLI commands are
  `suggest-cases --workspace <dir> --area <area> [--focus <text>] [--source
  <id> ...] [--ticket <key> ...] [--max-cases N] [--allow-fallback] [--reopen]
  [--json]`, `suggestions --workspace <dir> [--area <area>] [--status
  pending|accepted|rejected|edited|all] [--json]` (pure read, renders the
  escaped Markdown table) and `decide-suggestion --workspace <dir> --id <id>
  --status accepted|rejected|edited [--by human:owner] [--rationale "..."]
  [--file edited-case.json] [--no-promote] [--json]` (reading `--file` through
  `readDecisionInputFile`); all three exit `0` on success and `3` on error.
  Known limits: a suggestion run's model usage is not recorded in `state.json`
  and the run, role and job budget caps do not apply to it; an Analyst rerun
  after its inputs change rewrites `work/cases/<area>.json` without promoted
  suggestions (the ledger still records them as promoted); and concurrent
  suggestion commands on one workspace are not locked. The temporary
  `work/case-suggestions/<area>.json` artifact is always cleaned up after the
  Analyst runs and persisted under `<controlDir>/case-suggestions/<area>.json`,
  so unpromoted exploratory suggestions never invalidate an earlier verify stamp
  or `publish-specs --require-verified`.
  **Schema v3 areas (`v2/case-suggestions-v3.ts`):** when the target profile
  sets `test_design.enforce: true`, or the area file already has
  `schema_version: 3`, a suggestion is a Schema v3 case. The ledger item then
  also carries its context (`v3_context`: the statement parts and the owner
  questions its rules need), and the digest covers it. The gate merges each
  suggestion into the area's current cases and runs the full Analyst gate with
  every design obligation, so each accepted case can be promoted on its own: a
  case that brings a new rule covers all points of that rule. When the rules of
  one statement are split over several cases, the parts whose rule is not there
  yet are stored as deferred and count as uncovered until their case is promoted. Promotion repeats
  that check before the atomic write, stores a shared rule once and gives a
  question or part id that is already taken a free one. An area file with an
  older schema, or one that fails the current gate, is refused before any model
  turn; run the Analyst for the area again. A pending suggestion written for an
  older schema cannot enter a v3 area and is rejected by hand. An edit through
  `--file` keeps the item's context, so it cannot add a new rule or question.
- **Closed — Requirements intake:** `v2/requirements-intake.ts` implements
  deterministic free-text and hybrid requirements intake with three modes:
  `tagged-only` (the exact bench extraction), `auto` (tagged statements first;
  free-text extraction only for documents with no tagged lines, plus ticket
  acceptance criteria and description/body with title/summary fallback) and
  `free-text` (both tagged and untagged units in every `docs/**/*.{md,txt}` and
  `designs/**/*.{md,txt}` file and every ticket). Known bench files keep the
  exact `PRD`, `API`, `DESIGN-NOTES` and `DESIGN <screen>` prefixes; other docs
  get sanitized deterministic `DOC <UPPERCASE-SLUG>` prefixes (preserving
  nested paths) and design screens keep their case with other characters
  replaced by `-`. Two documents that map to one prefix (`docs/foo bar.md` and
  `docs/foo-bar.md`, or `foo.md` and `foo.txt`) and a repeated statement ID (a
  tag used twice) are refused instead of numbered or dropped, so adding a file
  can never move existing IDs to another document; file names with control or
  invisible characters are refused too. Tagged `AC<n>` ticket entries keep
  `<KEY> AC<n>`; untagged acceptance criteria become `<KEY> AC-F<n>`,
  free-text descriptions/bodies become `<KEY> P<n>` and a ticket with no
  criteria or description falls back to its title or summary as `<KEY> P1`.
  Ticket keys `PRD`, `API`, `DESIGN-NOTES`, `DESIGN`, `DOC`, `OWNER-ANS`,
  `none`, keys over 64 characters, keys containing `,`, `[` or `]`, and keys
  that look like secrets are refused; generated statement IDs are capped at 240 characters
  (matching `source_get`). The Markdown/plain-text parser tracks heading paths
  (`Heading > Subheading`, ATX and single-line Setext headings, except tagged
  lines or a sentence ending in `.`, `!` or `?` above `---`, which stay
  statements), skips YAML frontmatter, fenced code blocks (including indented
  fences inside lists, while keeping inline triple-backtick code spans as
  text), HTML comments (an unclosed `<!--` after other text on a line stays
  literal text), horizontal rules, table separator/header rows and headings,
  and extracts bullets (joining indented continuations), numbered items,
  paragraphs, blockquotes and table rows (`Column: value; Column: value`, or
  `value; value` without headers, redacting headers and cells individually
  before joining). Every free-text statement carries `kind: 'free-text'`,
  `section`, a 1-based `line` and a SHA-256 `sha256` over its final text. In
  `auto` and `free-text` modes every statement, tagged or free-text, passes
  through prose-safe redaction (redacting JWTs, `Authorization` headers,
  vendor prefixes, `key=value` assignments and secret-like `key: value` tokens
  without corrupting ordinary prose like `Password: must be at least 12
  characters`); ingested external docs and designs are redacted when written,
  and ticket JSON is redacted value by value (so the tracker always stays valid
  JSON). `tagged-only` keeps the exact bench text and refuses non-bench
  `--doc`/`--design` destinations that it would not index; in `auto` mode, a
  non-bench document that matches both tagged lines and untagged prose emits a
  warning so silent skips are visible. `intakeRequirements` and the CLI
  `intake-requirements --workspace <dir> [--doc <file> ...] [--design <file> ...]
  [--tickets <file.json>] [--mode auto|free-text|tagged-only]
  [--status current|stale|unknown] [--replace] [--json]` ingest external documents, designs and ticket JSON arrays or
  `{ tickets: [...], active_sprints?: [...] }` files into `inputs/docs/`,
  `inputs/designs/` and `inputs/tracker/all-tickets.json` (merge by `key`, or
  replace with `--replace`, which is refused without `--tickets` and clears
  stale `active_sprints` unless provided; repeated `--workspace`, `--tickets`
  or `--mode` flags are refused with exit `3`). Intake is fail-closed: the
  workspace and control directory must not overlap the repository in either
  direction, and an existing control directory must be a real non-symlink
  directory (intake never creates it, so a workspace without
  `<controlDir>/meta.json` gets no meta update and still needs `init` before
  `run`); external sources may use relative paths (including `..`) and are
  canonicalized against the workspace and control directory before and after
  opening; workspace and external inputs are read as bounded regular files
  (refusing symlinks, FIFOs, directories, files over 2 MiB, invalid UTF-8, a
  UTF-8 BOM, NUL bytes, prototype keys, dotfiles/unsafe filenames and bad
  extensions); two sources, or a source and an existing workspace file, whose
  names differ only by case or Unicode normalization are refused. All writes
  form one transaction: the verify stamp is removed first (and
  `state.verifyStampPath` is cleared in `<controlDir>/state.json` when
  present), ingested files, the tracker, the rebuilt statement inventory and
  `meta.json` are written atomically, and any failure restores every prior file
  (including the verify stamp and `state.json`) and removes the directories the
  call created. When `<controlDir>/meta.json` exists its `trackerHashes` entry
  for `inputs/tracker/all-tickets.json` is updated for an ingested tracker and
  its `inputsFingerprint` is recomputed. When a subsequent `run` reopens the
  Strategist on changed inputs, `dec-strategy` is reopened to `pending` so the
  owner must review the updated strategy. `extractStatementInventory` defaults
  to `tagged-only` when called without options, so every existing bench
  workspace and test keeps byte-for-byte identical statements. The
  `checkStrategyGate` and `checkAreaCasesGate` API hard rule accepts both
  tagged (`API §1.2`) and free-text (`API P1`) API statements; both gates match
  a ticket's statements exactly (`<KEY> AC<n>`, `<KEY> AC-F<n>`, `<KEY> P<n>`),
  a ticket key in a strategy group stands for all of that ticket's statements
  in the area-cases gate for any tracker key (not only `TM-<n>`), and
  `lintSpecFile` accepts `TM-<n>` or any ticket key present in
  `inputs/tracker/all-tickets.json` (while bench `runner/src/weblint.ts` stays
  strictly `TM-<n>`). Bench-only remains the old tagged-only extraction path;
  free-text intake is the real counterpart.
- **Closed — Native model providers (real):** `v2/adapters/native/` holds the
  `anthropic`, `openai`, `gemini` and `openai-compatible` drivers next to the
  optional OpenCode adapter. The target profile assigns a provider and model to
  each role, keys stay in the orchestrator process, and tools run in a jailed
  worker. Tested against loopback stubs
  (`v2/test/native-multi-provider.test.ts`); this repository records no live run
  through a native adapter.
- **Closed — Remote test environments (real):** `--allow-remote-target` with
  `target.allow_hosts`, as described in section 2. Tested with deterministic
  checks and local proxies; no run against a real remote environment is
  recorded.
- **Closed — Starting without test ids (real):** `locatorPolicy` in
  `v2/orchestrator/locator-policy.ts` gives the prompts, the spec lint, the
  testability stage, the repair checks, publication and the report one answer
  about locators. In a `semantic-first` project the Analyst names elements by
  role, name and label (`ui_targets[]`), specs use semantic locators, and a
  missing test id never blocks a case, a run or a publication. It is reported
  as testability debt, only with evidence from the current run, in
  `work/testability-debt.json` and the run report. A `missing-feature-bug`
  verdict becomes such debt only when every case that uses the test id passed in
  the same execution. The locator order is role, label, placeholder, text; a
  test id the profile allows (an allowlist or `testids: all`) comes last, only
  when no semantic locator singles out the element. A repair may not change an
  ARIA role or remove a locator without an allowed one in its place.
  `forbid: [nth]` refuses every pick by position the lint can trace, such as
  `.first()`, `.last()`, an index into `.all()` and `:nth-child()`.
  `testid-only` projects, including the frozen bench profile, behave as before.
  Tested with fake adapters (`v2/test/locator-policy-phase1a.test.ts`); live
  runs are pending owner approval.
- **Closed — Owner answers, outdated documents and open questions (real):** a
  project workspace collects every gap its cases ask about in
  `<controlDir>/onboarding-questions.json` (`v2/onboarding-questions.ts`).
  `onboarding-questions` lists them and `answer-question` records the owner's
  words as a citable requirement `OWNER-ANS A<n>` in
  `inputs/docs/owner-answers.json`; `owner-answers` lists, edits and revokes
  them. An edit or a revocation clears the verify stamp and makes the cases that
  cite the answer stale: a run that skips the Analyst and a publication are both
  refused. A document or design can carry `status: current | stale | unknown` in
  the target profile or through `intake-requirements --status`, and an
  expectation that only stale sources support is refused
  (`v2/orchestrator/source-freshness.ts`). The run report counts what is
  verified against a requirement, what was only observed and what waits for the
  owner, and never adds the second to the first; a case that rests only on
  `unknown` or `stale` sources is never verified. Open questions leave normal runs
  green and hold `--suite release` at exit `2`; an unreadable queue is exit `3`
  there. An answers file changed or deleted by hand blocks every further change
  until `intake-requirements` has run. Bench workspaces keep no queue
  and their inventories are unchanged. Tested with fake adapters
  (`v2/test/onboarding-phase1c.test.ts`); live runs are pending owner approval.
- **Done — Signed-in capture (real):** Phase 1d of the
  [onboarding roadmap](adr/startup-onboarding-roadmap.md). The optional `auth`
  section of the target profile says how to sign in (`api-cookie`, `api-json` or
  `form`) and names an element that only signed-in users see. The credentials
  come only from the environment variables of the actor. `aria_snapshot` takes
  an `actor`, and so does a screen in `inputs/visual-refs/screens.json`; the
  capture shows the page that account sees, or it is an error, never the sign-in
  page. Cookies, tokens and credentials are replaced in snapshots, errors and
  reports and masked in screenshots, and the session's private folder is removed
  after every capture (`v2/orchestrator/capture-session.ts`,
  `v2/broker/capture-auth.ts`). Use a test account with invented data: other
  personal data on a screen is masked only by `mask_selectors`. Single sign-on
  at another site and one-time codes are not supported. Tested at `$0` against
  local applications (`v2/test/signed-in-capture-phase1d.test.ts`), not against
  a real remote environment.
- **Implemented — Visual checks without a design (real):** Phase 2 of the
  onboarding roadmap. A team with outdated or missing designs declares its
  screens in `screens.json` version 2 and gets the `$0` checks at once: broken
  images, overflow, blank page, console errors and 5xx responses. When a person
  accepts the current look with `visual-baseline approve`, later comparisons ask
  whether the screen regressed. The baseline is kept in the control folder with
  its approver and hash, and a changed or unapproved one is refused with exit
  `3`. It is a regression reference, not proof that the screen is correct: a
  wrong price that was already there stays unnoticed. Tested at `$0` with fake
  comparers (`v2/test/visual-v2-phase2.test.ts`); how well a vision model finds
  regressions is `[not measured: pending owner approval]`.
- **Implemented — Discovery before the pipeline (real):** Phase 3 of the
  onboarding roadmap, for a product that does more than its documents say.
  `discover --workspace <dir> [--actor <name>] [--schema <file> ...]` lists the
  routes, forms and API operations of the application and compares them with the
  documents: documented, only in the application, or in conflict. It opens pages
  and never clicks, types or submits; addresses that name a sign-out, a deletion
  or another action are reported and not opened. `discovery-ledger` shows what
  was found and `decide-discovery` settles it. An approval needs a requirement in
  the person's own words, which becomes an owner answer that cases can cite. What
  the application does is never an expected result, so a case that cites a
  discovery is rejected, and nothing found changes a count or an exit code. Use a
  test environment and a test account: a link that changes something under a
  harmless name cannot be recognized. Tested at `$0` against local applications
  (`v2/test/discovery-phase3.test.ts`); a crawl of a real remote staging
  environment is `[unverified]` and needs the owner's approval.
- **Implemented — API call profile of a journey (real):** Phase 4a of the
  onboarding roadmap, for a team that asks why a screen is slow or why the server
  gets so many calls. `perf-profile --workspace <dir>` watches one spec
  (`--case <case-id>`) or a list of routes (`--route <path>`, with `--actor <name>`
  behind a sign-in) and writes a short report: which calls each check or route
  makes, and which are duplicates, N+1, waterfalls, polling or large. It is advice
  from one run, not a load test and not a performance requirement; confirm a
  duplicate on a production build, because React StrictMode repeats calls in
  development. It stands beside the pipeline: nothing in it changes a verdict, a
  count or an exit code of a run. No header value, query value or body is ever
  saved. Tested at `$0` against local applications
  (`v2/test/perf-profile-phase4a.test.ts`); a profile of a real remote staging
  environment is `[unverified]` and needs the owner's approval.
- **Implemented — A checked load script from a recorded journey (real):** Phase
  4b of the onboarding roadmap, for a team that has no performance test yet.
  `perf-synth --workspace <dir> --journey <id>` turns a profile of
  `perf-profile` into a k6 script, at `$0` and without a model. A profile holds no
  values, so a person writes in `perf-correlations.json` where each one comes
  from: an earlier answer, the environment or a harmless constant. One value
  without a rule stops the command, which lists everything that is missing. A
  secret in the file is refused. `--verify` runs the script once with one virtual
  user and compares it with the recording; only a script without a difference is
  marked as checked. That run sends the recorded calls, writes included, so use a
  test environment and a test account. It is no load test: it says that the script
  is the journey, not how fast the application is. Tested at `$0` with k6 v2.0.0 on
  macOS against local applications (`v2/test/perf-synth-phase4b.test.ts`); a real
  remote staging environment and k6 in the Linux jails are `[unverified]`.
- **Implemented — An approved small load run and a k6 export (real):** Phase 4c of
  the onboarding roadmap. A person allows one checked script for a small load with
  `perf-approve --workspace <dir> --journey <id> --by human:<name> --max-vus N
  --max-duration-s N --max-rps N`, at most 10 virtual users, 60 seconds and 25
  requests per second. `perf-run --approval <id>` runs exactly that script on
  exactly the web and API addresses of its check, at `$0`, and saves requests, checks
  and latency as observations. A changed script, address or recording, a revoked or
  expired approval and a cap above the approval stop it before anything is sent; two
  swapped addresses and `http` in place of `https` do too. It answers "does the
  journey still work with a few users at once", not "how much can the application
  serve". For load, stress and soak tests, `perf-export --journey <id> --out <dir>`
  writes the script, its hashes and instructions for the team's own load
  infrastructure; the approval of whoever owns the target is then up to the team.
  Every journey signs in again and repeats its writes, so use a test environment
  and a test account. In a company the approver should be the owner of the target;
  the name is not a verified identity. Tested at `$0` with k6 v2.0.0 on macOS
  against a local application (`v2/test/perf-run-phase4c.test.ts`); a real remote
  staging environment and k6 in the Linux jails are `[unverified]`.
- **Open — The rest of onboarding (real):** further surfaces (Phase 5) are deferred
  in the [onboarding roadmap](adr/startup-onboarding-roadmap.md). Test design that
  never invents a refusal rule (Phase 1b) is implemented.
- **Partly done — Visual ("human-eye") testing:** Recorded in
  [visual testing](adr/visual-human-eye-testing.md). Step 1 is implemented in
  `v2/visual-check.ts` (deterministic CI tests in
  `v2/test/visual-check.test.ts`). Step 2 is implemented in
  `v2/visual-compare.ts` with the bench-only calibration harness in
  `v2/evals/visual-defects/`, verified only with deterministic fake comparers
  (`v2/test/visual-compare.test.ts`); no production comparison adapter is
  bundled and no live multimodal comparison or calibration has run (pending
  owner approval). A
  single standalone, design-driven module built in two steps without modifying
  the 9-role functional core: Step 1 adds
  `inputs/visual-refs/` (reference PNG + route/viewport/mask config),
  Playwright screen capture into `work/visual-evidence/`, three `$0` sanity
  checks (broken image, horizontal overflow, blank page), side-by-side human
  review output, and `visual-check` / `--with-visual` CLI entrypoints; Step 2
  adds pluggable automated visual comparison (`Design PNG` vs `Live PNG`,
  defaulting to a cross-family multimodal VLM with optional `$0` perceptual
  pre-filtering or enterprise Visual AI adapter), a deterministic output gate,
  and a **bench-only** HTML planted-defect calibration check under `v2/evals/`.
  A second **bench-only** harness, `v2/evals/visual-bench/`, runs the module
  end to end (local Golden Design server, jailed capture, both steps, graded
  report; `v2/test/visual-bench.test.ts`); its Step 1 grading is deterministic
  and its Step 2 has run only on the fake comparer (live detection pending
  owner approval).
- **Open — Owner product roadmap decisions (2026-12-30, real — pending multi-model design review before implementation):**
  - **Test-ID maturity & guided migration path:** keep `semantic-first` as the
    zero-code-change Day-1 onboarding default so teams get immediate coverage,
    while surfacing missing `data-testid` controls as prioritized testability
    debt and guiding project owners (with explicit owner approval) toward
    `testid-first` / `testid-only` locator durability across i18n and UI copy
    changes.
  - **Approved Copy Lock (`Pass — Needs Approval`):** when customer docs
    paraphrase an expected UI message rather than stating exact literal copy,
    never silently accept live text as an unconditional pass; surface captured
    text + visual snippet in a lightweight owner review queue (*Approve & Lock*
    / *Edit Expected Copy* / *File Bug*), persisting approved expectations in a
    signed/versioned lock so subsequent CI runs become deterministic `Pass`
    until the copy changes.
  - **Atlas discovery for icon-only buttons & expandable/accordion controls:**
    extend Stage 5 structural discovery safely to icon-only controls (e.g.,
    settings/menu icons via accessibility metadata) and disclosure/accordion
    panels (`aria-expanded="false"`, `<details>`) without live-value leakage.
  - **Deterministic API-contract quarantine allowlist:** whenever OpenAPI,
    Swagger, API docs, or route manifests are provided, analyze endpoints up
    front before Atlas discovery to allowlist documented read-only `GET`
    endpoints and fail-closed on mutating or undocumented API calls (so
    mutating calls hit the server for the first time only during actual test
    execution), keeping URL-word filtering strictly as a fallback when no API
    contract exists.
