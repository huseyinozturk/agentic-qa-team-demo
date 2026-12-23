# Startup onboarding roadmap

*Owner-approved consensus plan, 23 Dec 2026. Phase 0 and Phase 1a are
implemented with this record. Every later phase is a decision about order and
boundaries, not a claim that the code exists.*

## Context

Entologiq is a surface-agnostic autonomous QA methodology: deterministic gates,
1-to-1 requirement traceability, isolated execution and an independent
cross-family audit. The bench proved that method on a well-documented product.
A young company rarely looks like that. The owner named four situations that a
first customer brings, usually all at once, with the request to start testing
today:

1. **Thin and incomplete documents.** Flows are described on the surface, not
   from a tester's point of view, and the product does more than its documents
   say.
2. **Partly outdated designs.** Some screens match the design, others moved on.
3. **No performance testing.** Nobody knows which calls a screen makes, how
   often, or how to replay the same journey under load.
4. **No test ids.** The application has no `data-testid`, and the team will not
   wait for them.

A review of the code on 23 Dec 2026 found what stood in the way:

| Finding | Where | Situation |
|---|---|---|
| A `semantic-first` profile was honored by the spec lint but not by the prompts, the testability stage, the repair checks or spec publication, so a green run without test ids still ended with exit `2` | `v2/prompts.ts`, `v2/orchestrator/engine.ts`, `v2/orchestrator/repair.ts`, `v2/spec-publish.ts` | 4 |
| A profile that forbids `nth` still accepted `.first()` and `.last()` | `v2/broker/spec-policy.ts` | 4 |
| A project target gets page snapshots only as a guest | `v2/broker/aria.ts` | 1, 2, 4 |
| The test-design rules can demand a refusal case that no source states, and their language cues are English only | `v2/orchestrator/design-obligations.ts` | 1 |
| A case suggestion cannot be promoted into a Schema v3 area file | `v2/case-suggestions.ts` | 1 |
| An answered question does not become a source that a case can cite | `v2/inbox.ts`, `v2/requirements-intake.ts` | 1, 2 |
| A screen without a design gets no visual check, and an old design note counts like a current one | `v2/visual-check.ts`, `v2/requirements-intake.ts` | 2 |
| Nothing records or replays network traffic | none | 3 |

Labels follow [real-world adoption](../real-world-adoption.md): **real** is how
the team works at a company, **bench-only** exists to measure or test the QA
team itself.

## Decision

Remove the small blockers in the core first (Phases 1a to 1d), then build the
visual, discovery and performance work on top. The other order would feed more
unverified input into gates that already ask for rules nobody stated.

### Principles for every phase

- **Working on day one is not verified on day one (real).** A report never
  mixes three numbers: *verified against a requirement*, *observed only* and
  *awaiting owner answer*. Only the first counts as coverage.
- **What the application does is not what it should do (real).** Crawling,
  baselines and traffic traces say what exists. They never supply an expected
  value.
- **No invented rules (real).** A question without a stated answer goes to the
  owner, with its id and its source.
- **Opt-in modules stay outside the functional core (real).** Visual,
  discovery and performance work never change the nine roles or a functional
  exit code.
- **The frozen benchmark does not move (bench-only).** In every phase
  `v2/test/profile-tokenmart-parity.test.ts` passes unchanged.

### Phase overview

| Phase | Scope | Label | Depends on | Status |
|---|---|---|---|---|
| 0 | Document alignment; messy onboarding fixture | documents real, fixture bench-only | none | implemented |
| 1a | One locator policy; start without test ids | real | 0 | implemented |
| 1b | Open-world test design | real | 0 | planned |
| 1c | Owner answers, source freshness, three-count report | real | 0 | planned |
| 1d | Signed-in capture | real | 0 | planned |
| 2 | Visual checks without a design; approved live baselines | real | 1c, 1d | planned |
| 3 | Discovery before the pipeline | real | 1b, 1c, 1d | planned |
| 4a | API call profile per screen and step | real | 1d | planned |
| 4b | Deterministic trace-to-k6 compiler | real | 4a and an approved loopback spike | planned |
| 4c | Approved small load run; k6 export | real | 4b | planned |
| 5 | Execution surface adapters; test id patch proposals | real | a second funded surface | deferred |

Phase 4a does not depend on discovery. It may move forward to directly after
Phase 1d when a customer asks for the API call report first.

File names of planned modules below are working names. They are written without
code formatting because the files do not exist yet.

### Phase 0: aligned documents and a messy fixture

- **Document alignment (real).** The productization decision, the adoption
  record and the baseline now say that the native model provider adapters
  (`v2/adapters/native/`) and `--allow-remote-target`
  (`v2/orchestrator/target-egress.ts`) are implemented, and what is still open.
- **Messy onboarding fixture (bench-only).** `v2/test/fixtures/onboarding-messy/`
  is a small invented project with no test ids, untagged prose requirements, an
  outdated design note and thin tickets. It has documents only. The parts that
  need a running application (undocumented routes, repeated API calls, a
  sign-in) are added by the phase that first tests them.

### Phase 1a: one locator policy, start without test ids

- **One policy (real).** `locatorPolicy(profile)` in
  `v2/orchestrator/locator-policy.ts` is the only reader of the profile's
  `locators` section, apart from `v2/profile.ts`, which validates it. Project
  setup, the prompts, the spec lint, the testability stage, the repair checks,
  the exit code, publication and the reports ask it, so a prompt cannot order a
  locator that the lint refuses.
- **Semantic UI targets (real).** Under `semantic-first` the Analyst names
  elements in `ui_targets[]` by accessible role, name or label, and specs use
  role, label, placeholder and text locators. The field is optional; existing
  cases stay valid.
- **Testability debt (real).** Under `semantic-first` a missing test id blocks
  nothing. It becomes debt only with evidence from the current run: a judged
  `testid-request` whose words are in the captured page, a locator that matched
  several elements, or a control without an accessible name. The execution
  overrules a `missing-feature-bug` verdict, which then becomes debt, only when
  every case that uses the test id passed in that same execution. The debt is
  written to `work/testability-debt.json` and the run report, raises no owner
  decision and leaves a green run at exit `0`. A well-formed `testid-request`
  left pending in the inbox blocks neither the exit code nor publication; a
  malformed one blocks both.
- **No picks by position (real).** `forbid: [nth]` now also refuses `.first()`
  and `.last()` on a locator, an index or `.at()` on the list from `.all()`, a
  computed member name on a locator, and `nth=`, `:nth-*()` or an XPath position
  inside a selector string (`v2/broker/positional-locators.ts`). The check
  follows the syntax tree inside one file, so it does not recognize a locator
  that arrives without a type through a parameter or from another file.
- **Roles and names are the contract in a repair (real).** A `semantic-first`
  repair may not turn one ARIA role into another, drop a designed name, or
  remove a locator without an allowed one in its place
  (`v2/orchestrator/repair-locators.ts`).
- **Unchanged (real).** Repairs still need every D3 check and the owner's
  approval. Failing specs, audit flags and pending repairs still block
  publication. `testid-only` profiles behave as before.

### Phase 1b: open-world test design

- **Stated closure (real).** A refusal case is required only when a source
  closes the rule ("only", "nobody else"). "Admins can delete invoices" alone
  produces an owner question, not a refusal test.
- **Grounded actors, states and events (real).** Each one must appear in a
  cited source or in the target profile.
- **Vagueness detector (real).** Verbs such as "manage" or "handle" and
  unmeasurable words such as "quickly" lead to a standard set of questions.
- **Language cue packs (real).** The cue patterns move into one pack per
  language, chosen in the profile. English and Turkish come first.
- **Schema v3 suggestions (real).** `case-suggestions` writes and promotes
  Schema v3 cases.

### Phase 1c: owner answers, source freshness and an honest report

- **`owner-answers` source (real).** Approved discoveries and answered
  clarifications share one citable source. Each entry records its origin
  (`discovery` or `clarification`), approver, date and SHA-256 hash. A changed
  answer marks every case that cites it as stale.
- **Source freshness (real).** Documents and designs carry
  `status: current | stale | unknown`. An expectation that rests only on stale
  sources is rejected.
- **Three-count onboarding report (real).** The counts are **verified against a
  requirement**, **observed only** and **awaiting owner answer**.
- **Onboarding question queue (real).** Onboarding questions get their own
  queue. It does not rely on `smoke-only`, which blocks on references it cannot
  resolve. The release hard gate always stays `all`.

### Phase 1d: signed-in capture

- **Signed-in sessions (real).** Page snapshots, visual captures and network
  traces can sign in as an actor of the target profile, so screens behind a
  sign-in stop looking like the sign-in page. Session data stays in the job's
  private folder and never reaches a prompt, an artifact or a report.

### Phase 2: visual checks without a design

- **`screens.json` version 2 (real).** `design_ref` becomes optional and
  `design_status` is `current | stale | none`.
- **`$0` hygiene without a design (real).** The broken-image, overflow and
  blank-page checks run on every declared screen and add console errors and 5xx
  responses. Allowlisted remote targets are supported.
- **Approved live baselines (real).** `visual-baseline approve` stores a live
  screen under `<controlDir>/visual-baselines/` with its hash and approver. It
  never writes into `inputs/visual-refs/`, and nothing updates a baseline
  without a person.
- **Live-baseline rubric (real).** A separate rubric for the vision model asks
  only whether the screen still looks like its baseline. The report says that a
  wrong price or text is outside this check.
- **No new npm dependency (real).** `pixelmatch` and `pngjs` are not added. A
  structural comparison (accessibility tree and element boxes) with the
  installed Playwright is a feasibility item: `[unverified]`.

### Phase 3: discovery before the pipeline

- **Standalone module (real),** working name v2/discovery/. A `$0` jailed
  black-box crawler that only navigates. A deny-list covers sign-out and every
  mutating action, and routes, hosts and time are capped. Its output is redacted
  structured data, not raw page content.
- **Schema intake (real).** OpenAPI and GraphQL schemas are read as an inventory
  of what exists.
- **Three-way comparison (real).** Each item is in the documents and the
  application, only in the application, or in conflict.
- **Separate ledger (real).** Findings live in
  `<controlDir>/discovery-ledger.json`, not in the Decision Inbox. An approved
  finding becomes an `owner-answers` entry.
- **Hard rule (real).** Discovery never supplies an `expected_value`.

### Phase 4: performance as its own module

Working name v2/perf/, opt-in. It is **not** a functional surface adapter:
an adapter proves check items one by one, a load test measures latency
distributions against a threshold. Forcing one into the other would break
1-to-1 traceability.

**4a, `perf-profile` (real)**

- Records the network calls of a journey in two modes: attached to a spec, with
  each call attributed to an `expect` item id, or from a plain route list, with
  every call labelled `unattributed`.
- Redacts a trace before it is written to disk.
- Reports client-side duplicates, N+1 patterns, waterfalls, polling and large
  payloads. The report warns that React StrictMode repeats calls in a
  development build.

**4b, `perf-synth` (real)**

- Compiles a trace into a k6 script deterministically, at `$0`. No model writes
  a load script.
- `perf-correlations.json` holds extraction rules only, never a captured token
  or cookie. A dynamic value without a rule stops the compiler.
- Parallel browser calls become `http.batch` with an explicit concurrency limit.
- A run with 1 virtual user and 1 iteration must match the trace (method, path
  template, status class, count and order) before any larger run.
- Comes after an owner-approved spike on `127.0.0.1` that checks trace-to-item
  attribution and the k6 replay. Both are `[unverified]` today.

**4c, `perf-run --approval <id>` (real)**

- The approval names the script hash and the host. A wrapper enforces the caps
  on virtual users, duration and requests per second, and refuses k6
  environment variables or flags that would raise them.
- Larger load, stress and soak tests are exported as a self-contained k6 bundle
  that the customer runs on its own load infrastructure.

### Phase 5: deferred

- **Execution surface adapters (real).** Extraction starts when a second
  functional surface is funded, as decided in
  [tool-agnostic core](tool-agnostic-qa-core-and-surface-adapters.md).
- **Test id patch proposals (real).** Optional proposals that add only a
  `data-testid` attribute to the application code, for controls the debt list
  names. A person reviews and merges them.

### Required `$0` negative CI gates (bench-only)

A phase is done only when these tests pass without a model call, with fake
adapters and local fixtures.

| Phase | What CI must prove |
|---|---|
| 0 | A decision record that names a missing file fails; the messy fixture validates and initializes |
| 1a | `.first()` and `.last()` are refused under `forbid: [nth]`; no prompt orders a test id when the profile declares none; a green run without test ids exits `0` and can be published; the same request still blocks under `testid-only`; failing specs, audit flags and repairs still block |
| 1b | "Admins can …" without a closure yields a question, not a refusal case; an actor or state absent from every source is rejected; a vague Turkish sentence triggers the same questions as its English version |
| 1c | An expectation that cites only stale sources is rejected; a changed answer marks its cases stale; an observed item is never counted as verified; an open onboarding question cannot pass the release gate |
| 1d | No session value appears in a prompt, artifact, report or archive; a failed sign-in is an error, never a guest snapshot |
| 2 | A baseline without an approval is refused; a stale design is never compared as current; on-screen instructions change no result |
| 3 | A case that takes `expected_value` from discovery is rejected; sign-out, delete and form submission are never triggered; route, host and time caps hold; page text cannot change a decision |
| 4a | No secret reaches the disk; a standalone trace is never attributed to a check item |
| 4b | A dynamic value without an extraction rule stops the compiler; a script that differs from its trace fails the 1-user check |
| 4c | A run without a matching approval, script hash and host is refused; an environment variable cannot raise a cap |
| 5 | A patch that changes anything except a `data-testid` attribute is refused |

### Non-goals

- Crawling or loading a production environment automatically.
- Updating a visual baseline without a person's approval.
- Letting a model write a load script, or running one that did not pass the
  1-user check.
- Giving agents the application's source code. Discovery stays black-box; a
  deterministic route list extractor could become a separate opt-in tool later.
- Self-healing. Repairs, baselines and patches stay proposals.
- Holding back the first tests until the application has test ids.

## Consequences

- A project without test ids can go from its documents to published specs
  today. This is proven with fake adapters and a fake suite executor; no live
  model run on such a project has been made: `[not measured: pending owner
  approval]`.
- Weak accessibility shows up as testability debt with evidence, a short list
  for the application team instead of a precondition.
- Semantic locators depend on visible names. A renamed button or another UI
  language fails a spec, so prompts tell the writer to pin the locale, and a
  changed designed name is a finding, not a repair.
- Until Phase 1b lands, a project with `test_design.enforce: true` can still be
  asked for refusal cases that no source states. Until Phase 1c lands, an
  outdated document counts like a current one. Review the first cases of a new
  project with that in mind.
- Each phase is a separate change with its own review. Nothing here approves a
  live model run, a crawl of a customer's system or a load run.

## Revisit conditions

Change the order when a customer needs the API call report before anything else
(Phase 4a after 1d), when the loopback spike shows that calls cannot be
attributed to check items reliably, or when a second execution surface is
funded.
