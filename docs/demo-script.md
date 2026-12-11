# Demo script: 10 minutes

> **Status note (12 Dec 2026).** This script was written and dry-run on
> 9 Dec 2026, before the December held-out series. The primary held-out series
> has since run (6 of 6 runs); quote measured values only from
> [eval-report-2026-12.md](eval-report-2026-12.md), and read the "Not run live
> yet" line below as the 9 Dec state.

Audience: a VP of Engineering or a Head of QA. Goal: show an agentic QA system
where nine narrow model roles do the judgement and deterministic code owns
control flow, execution, validation and evidence. The v2 proof uses only `$0`
deterministic commands; it makes no model calls and spends no quota. Do not run
`node v2/cli.ts run` or `resume` during the demo.

On 9 Dec 2026 every proof command below was dry-run twice: in this checkout and
in a fresh `git clone` (at commit `e92298a`, plus the Day 16 documents) after
the setup block below. Each short command exited 0 within a few seconds and
`./scripts/ci.sh` exited 0 in about a minute; none changed `git status`. The
setup commands are the standard clean-clone install and make no model call.

## Before the audience joins (not timed)

Prepare a clean clone with Node 22.18 or newer (`engines` in `package.json`);
the repository runs its TypeScript files directly with `node`. The web app that
the stack tests build has its own lockfile, so it needs its own install; without
it, seven stack tests in `control/test/stack.test.ts` fail with
`vite: command not found`.

```sh
npm ci
npm ci --prefix web
npx playwright install chromium
```

Run the full no-model gate once and keep its output on screen:

```sh
./scripts/ci.sh
```

The line to point at later is `0 fail` and `0 todo`. On macOS the only skips
are the 8 Linux bwrap and container cases in `jail-contract.test.ts`; the
separate Linux CI lane runs them with `QA_REQUIRE_SANDBOX_BACKENDS`.

The short proof that this checkout is healthy, each command a few seconds:

```sh
node v2/contracts.ts --check
node --test v2/test/jail-escape.test.ts
node --test v2/test/jail-contract.test.ts
node --test v2/test/day7-ast-mapping.test.ts
node --test v2/test/day10-repair-fresh-triage.test.ts
node --test v2/test/day12-reports-audit-gate.test.ts
node --test v2/test/day16-portfolio-docs.test.ts
```

## 0. Opening: what this is and what has not run live [0:00–0:40]

Say the scope first, before any claim:

- Built and tested with deterministic code: nine role contracts, the dual jail
  and broker, AST mapping, repair checks, the run report, PRD traceability, the
  judge gate and the pre-registered protocol.
- Not run live yet: no held-out run has executed, so bugs found, false bug
  drafts, cost per verified case, kill rate, judge kappa and auditor recall are
  placeholders such as `[N of M]`, `[$X]` and `[K%]`. The live repair scenarios,
  the per-shard auditor peak and a local Linux run are also pending.
- Not built: the Phase 2 execution surface adapters; today the surface is
  Playwright.

Point at the `./scripts/ci.sh` output: `0 fail`, `0 todo`.

## 1. Nine roles, one contract [0:40–1:40]

Open `v2/CONTRACTS.md`. The table has nine rows: `watcher`, `strategist`,
`analyst`, `testability-judge`, `automation-api`, `automation-web`,
`triage-drafter`, `repair-proposer` and `auditor`. Point out that the file is
generated from `v2/roles.yaml`; the CI check fails if someone edits the table by
hand.

The sentence to say: "The roles never talk to each other. Every handoff is a
file and a deterministic gate, and the orchestrator is the only component that
moves a stage."

Then show the stage order in `v2/orchestrator/engine.ts` and the state machine
in `v2/orchestrator/state.ts`. The point is not the diagram; it is that a
rate-limit pause or a crash resumes at the unfinished shard, not at the start.

Run the contract check again in the terminal:

```sh
node v2/contracts.ts --check
```

## 2. Kernel sandbox and the broker boundary [1:40–2:55]

Open `v2/THREAT-MODEL.md`. Walk the Lethal Trifecta section: private data (the
model credential), untrusted content (tickets, chat, page text), and a way out
(shell plus an open network). Then say what changed: no role has shell; every role's
generated permission config denies `skill`, `task` and `webfetch`; the agent
jail reaches only loopback and the egress proxy; and specs run in a second,
credential-free runner jail behind the broker.

Show the two tests:

```sh
node --test v2/test/jail-escape.test.ts
node --test v2/test/jail-contract.test.ts
```

The first test is the macOS Seatbelt proof: spec-like code cannot read the
auth home or open an external TCP connection, no role has Bash, and an auditor
shard cannot read another shard's files. The second is the backend contract:
Seatbelt on macOS, bwrap and container on Linux, the same probes against each.
A backend is accepted only when the whole contract passes.

The honest caveat: the egress proxy depends on the runtime honoring
`HTTPS_PROXY`; that residual risk is written down, and the Linux lane is a
separate CI job, not a local macOS result.

## 3. AST traceability and the kill matrix [2:55–4:10]

Open `v2/orchestrator/mapping-ast.ts` and point at the rule list: missing
expected value, unawaited matcher, conditional or unreachable assertion,
unguarded loop, forbidden modifier, empty-page assertion, ambiguous substring,
tautology, and the `soft-assertion` flag. The AST is not a style checker; it
answers one question: does every check item have a real assertion that carries
its id and, where the case states a value, that value?

Run:

```sh
node --test v2/test/day7-ast-mapping.test.ts
```

Then open `v2/evals/kill-matrix.ts`. The kill matrix is the second half of the
claim: a mapped assertion can exist and still be insensitive. The matrix runs
the suite clean three times, excludes flaky specs, then turns each seeded bug on
and records which case kills it. Say the limit: the AST proves assertions exist;
the kill matrix proves they are sensitive when it is run. Neither proves the
case is the right case.

Show the generated document shape in `v2/prd-analysis.ts`: statement → parts →
rules → cases → check items → assertion file and line → last result. The
workspace output is `work/prd-analysis.md`.

## 4. Repair proposals, not self-healing tests [4:10–5:25]

Open `v2/orchestrator/repair.ts`. The one-line rule: a model may propose a
line-ranged edit; it may never apply one. Walk the path:

- `triage-drafter` is read-only and may request a repair only for a settled
  `selector` or `test` finding.
- The orchestrator builds a capped `RepairPacket` (48 KB default), including the
  Playwright `# Page snapshot`, the design test ids, the case's item ids and the
  untrusted watch context.
- `repair-proposer` has one writable literal, `work/repair-proposals/<area>.json`,
  zero MCP tools, and no way to touch `e2e/web/`.
- Five deterministic check groups run before the owner sees anything: assertion
  and item immutability (including `expect.soft` and `expect.poll`), allowed
  kinds and locator rank, watch provenance for app changes, pre-trial lint plus
  a trial run plus the kill-guard, and one proposal per case per run.
- The owner decides in the inbox. `node v2/cli.ts decide --workspace <workspace>
  --id <id> --status approved` rechecks `before_sha256`, applies the edit, reruns
  only that case, and reopens only the dependent jobs.

Run:

```sh
node --test v2/test/day10-repair-fresh-triage.test.ts
```

The honest limit: the kill-guard says `not-applicable` when no kill matrix
exists, and the live `change-rename-chat` and `missing-testids` checks are
scheduled for the consolidated live run.

## 5. Execution, evidence and the two reader documents [5:25–6:25]

Open `v2/orchestrator/runner.ts`. Stage 6 runs the suite, reruns each failing
case in isolation up to two times, and derives `persistent` or `intermittent`
from those reruns. The evidence packet is what the next role sees; a rerun never
changes a case's result.

Then show the two documents the owner receives. `v2/report.ts` writes cost per
job, cost per verified case and per bug, the security lines, the gate-rejection
counts and the auditor's largest per-shard attempt. `v2/prd-analysis.ts` writes
the requirement chain. Both are written before the verify stamp, so the stamp
covers the documents the owner reads.

Run:

```sh
node --test v2/test/day12-reports-audit-gate.test.ts
```

The point: the report is generated from state and evidence, not written by a
model from memory.

## 6. Pre-registered evaluation and honest limits [6:25–7:40]

Open `v2/EVAL-PROTOCOL.md`. The protocol was written before the first held-out
run. It fixes the scenarios, the metrics, the minimum `n = 3`, pass@k and pass^k,
the judge rules, the caps and the stopping rules. Section 8 says no held-out run
has executed. That is why the case study has placeholders such as `[N of M]`,
`[$X]` and `[K%]`.

Open `docs/case-study-v2.md`. Point at the verified-claims table: every row has
a source, date and `n`, a status, what it does not prove, and a reproducing
command. The status is `Measured (deterministic)`, `Pending (consolidated live
run)`, or, for the one pre-plan token figure, `Measured (earlier live run)`. No
estimated number is presented as measured.

The line to say: "The design is finished enough to measure. The measurement is
not finished, and I am not going to fill the brackets with a guess."

## 7. Architecture and the Phase 2 boundary [7:40–9:20]

Open `docs/architecture-v2.md`. Walk the three diagrams:

1. The nine-role pipeline from Watcher to the Owner Inbox, with the two owner
   gates.
2. The dual-jail boundary: agent jail ↔ host MCP broker ↔ credential-free
   runner jail → local stack, with Seatbelt and bwrap/container backends.
3. The Phase 2 boundary: the tool-agnostic QA core versus replaceable execution
   surface adapters. The diagram is explicitly marked "Phase 2 target boundary
   (not yet abstracted in code)."

Point at the component table. Every row names the exact `v2/` file. Then be
explicit about what is still coupled to Playwright: the runner
(`runner/src/cli.ts` and `v2/broker/tools.ts`), the AST mapper
(`v2/orchestrator/mapping-ast.ts`), the aria snapshot and locator provider
(`runAriaWorker` in `v2/broker/aria.ts` launching the Playwright worker
`v2/broker/aria-worker.ts` in the runner jail), and the target profile in four
`v2/prompts.ts` lines (66, 104, 153 and 175). Moving the target profile into an
adapter is Phase 2 work; the four lines remain today.

The architectural trade-off to state: keeping `e2e/web/` Playwright-coupled in
Phase 1 avoided inventing a four-method interface before a second real surface
existed. The upstream core schemas (watch, strategy, area cases, testability,
automation area, triage, audit and decisions) stayed surface-free. The
repair proposal's `e2e/web/` spec path and its
`getByTestId|getByRole|getByLabel|getByText` locator pattern in
`v2/schemas.ts`, and the `spec_lint` and `aria_snapshot` input schemas in
`v2/broker/tools.ts`, are surface-shaped and move with the Phase 2 adapter
extraction. The next adapter starts only when there is a funded second surface
and a fixture set.

## 8. Likely questions and close [9:20–10:00]

- **Why not one agent that does everything?** Silent omissions and lost work.
  `v2/LESSONS-LEARNED.md` section 1 shows the failure; the stage engine and the
  nine contracts are the answer.
- **How do you know the tests test anything?** AST mapping proves the assertion
  exists and carries the item id and expected value. The kill matrix proves
  sensitivity when run. Neither proves the case is right; the calibrated analyst
  evaluation and answer key do that, and that measurement is pending.
- **What is actually measured today?** The deterministic claims in
  `docs/case-study-v2.md`: nine roles, the jail suites, 15 repository specs with
  zero AST findings, the 12 planted audit defects the harness defines, and 0
  `todo` tests. Not the held-out bug count, false-draft rate, cost, kill rate or
  kappa.
- **Does the team change tests until they pass?** No. App failures become bugs;
  only settled script failures become proposals; the owner approves; code
  rechecks the hash before applying.
- **What does a run cost?** The caps are in `v2/roles.yaml`; the report has cost
  per verified case, per bug and per approved repair. The held-out value is
  `[$X]` until the consolidated run.
- **Is this production-ready?** No. The Linux local lane, the live held-out
  runs and the Phase 2 execution surface adapters are open. The security and
  deterministic controls are built; the multi-surface abstraction is not.
- **What failed?** The limits section in `v2/EVAL-PROTOCOL.md`, the open items
  in `v2/BASELINE.md`, and the ADRs for decisions that were reversed.

Close on the one sentence a VP should remember: "Nine narrow roles make the
judgement calls; code decides what is valid, what runs and what may change."
