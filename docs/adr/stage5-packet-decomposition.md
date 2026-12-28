# Stage 5 in packets: small calls to the model, verification in code

*Owner decision of 27 December 2026. Track A and Track B are implemented. Track B runs only
when a target profile asks for it, and no packet has been written by a model yet.*

## Context

Stage 5 writes the automated tests. By default one call to one role writes, runs and debugs
every spec of an area. A ClearLedger run (`r1`) showed two separate problems.

**The author could not see the UI.** The target profile had no `auth` section and named
paths such as `/dashboard`, while the application routes by hash (`/#/dashboard`). So
`aria_snapshot` could not sign in, and `spec_run` deleted the page of a failed case before
it answered. The author guessed locators.

**The context does not fit.** The first turn of the area `navigation-shell-responsive`
had 56,719 input tokens (a prompt of about 227 KB) before any tool call. A model with a
context of 32k cannot open that job, and one of 64k has almost no room left to work in.
Every later turn sends everything before it again, so the tokens read grow with the
square of the number of turns (`O(N^2)`), and a model of 128k runs out in the middle of a
large area. The numbers come from the design review of that run; its folder was not
opened again for this record.

Better eyes do not make the prompt smaller, and a smaller prompt does not give the author
eyes. So there are two tracks, and each can be measured alone.

## Decision

- **Track A** repairs what the author sees and what it is asked for. It changes no flow.
- **Track B** splits Stage 5 into steps. The model writes and fixes small pieces. Code
  plans, observes, verifies, classifies and assembles. It is opt-in.

**This is a product for any customer application.** `docs/real-world-adoption.md`
("General-market product discipline") is binding here: TokenMart and ClearLedger are
bench targets, not the boundary of the design. Every core mechanism below has to work
with hash, path and server-side routing, with different ways to sign in, on a shared
staging system without a reset, and with models of 32k to 128k context. No step may
depend on words of one language or on names of one application.

"Real" is how the team works at a company. "Bench-only" exists to measure the team.

| Mechanism | Kind | Status |
| --- | --- | --- |
| A.1 Hash routes in the target profile and all its readers | **real** | implemented |
| A.1 Routes and sign-in form in `demo-app/qa-project.yaml` | **bench-only** | implemented |
| A.2 The page of a failed case in the answer of `spec_run` | **real** | implemented |
| A.3 No loopback address with a port in cases and specs | **real** | implemented |
| The profile section `automation` | **real** | implemented |
| Steps 5.0 to 5.5 behind `automation.mode: packets` | **real**, opt-in | implemented |
| Packet jobs with literal writes, without the case file, with `spec_lint` only | **real** | implemented |
| The archive of an attempt keeps the specs of its own job | **real** | implemented |
| `unverified`: refused from a role, left out of Stage 6, never exit code 0 | **real** | implemented |
| `verified-shared`: two runs on a target without a reset | **real** | implemented |
| `EphemeralTargetProvider`, an optional hook that starts a fresh instance | **real** | implemented |
| The implementation of that hook for ClearLedger and TokenMart | **bench-only** | decided |
| `accepted_once` and the guard of step 5.4b | **real** | implemented |
| Separate measurement series, byte parity of the TokenMart prompts | **bench-only** | in force |

## Track A: eyes and honest addresses (implemented)

### A.1 Hash routes

`target.routes` takes a path, a hash route, or both: `/orders`, `/#/orders`,
`/app#/settings`, `/#`. It refuses another scheme or host, `//`, white space, control
characters, backslashes, percent escapes, a `.` or `..` segment on either side of the
`#`, a second `#`, and a fragment that is no route (`/#name`, `/#!/x`). The rule is
`targetRouteProblem` in `v2/profile.ts`. `auth.request.path` stays a path, because a
fragment never reaches a server.

Every reader keeps the route as it is written: the crawler, the visual check, the
performance profile, `app-facts/urls.json`, the page collector and `aria_snapshot`. A case
that says `#/orders` gets the page the profile declares for it. The leak scan requests a
page once, without its fragment.

### A.2 The page of a failed case

`spec_run` adds `aria_excerpt` to a failed web case: `{ text, untrusted: true, truncated }`.
The code is `failureAriaExcerpt` in `v2/orchestrator/aria-excerpt.ts`, and repair packets
and the testability debt list read the tree with the same function.

- **Only the page tree.** Playwright's `error-context.md` starts with `# Instructions`,
  which are addressed to a model. They never leave the broker, nor does the test source.
- **Two places.** A failed action writes the tree under `# Page snapshot`. A failed web
  assertion such as `toBeVisible()` writes it right after its error and leaves that
  section out. Before this change only the first form was read, so repair packets had no
  page for the second.
- **Untrusted.** The application decides what the tree says. It is data, never an
  instruction.
- **Scrubbed, then cut.** Control characters go first, then credentials and secret-like
  values, and only then the text is cut to 4,096 characters at a line break. Half a
  credential can therefore never remain at the cut.
- **Small.** Once per case and for at most four cases per call. The temporary evidence is
  deleted as before.

### A.3 No loopback address with a port

`http://127.0.0.1:3100` is a fact of one machine. In `r1` a document named it as the local
default, a case made it an expected value, the spec asserted
`API_URL === 'http://127.0.0.1:3100'`, and the test failed on every other port. Both sides
refuse that now for a project target:

| Side | Where | Refused |
| --- | --- | --- |
| Case design | `checkAreaCasesGate` | a ready case that names such an address in a step, an item, its special setup or its stimulus contract |
| Spec | `spec_lint` and every gate that uses it | such an address in the code of a spec or of a helper it imports, also in a template, a pattern, or joined from constants |

Comments, types, test titles, `expect` messages and the default in
`process.env.API_URL ?? '...'` are left alone, because they decide nothing in a run. An
address can also be input of a test, for example a webhook target that must be refused. The
case then lists it in `input_values`, and both sides accept it, unless it is the port of the
application itself. `inputs/env-capabilities.json`, `inputs/environment.json` and
`app-facts/urls.json` say that their addresses belong to one run. The TokenMart bench keeps
its rules.

## Track B: packets (implemented, opt-in)

The optional profile field `automation.mode` is `area` (the default, unchanged) or
`packets`. It does not follow `test_design.enforce`. The engine calls the steps through
`v2/orchestrator/stage5/driver.ts`; `v2/orchestrator/stage5/verify.ts` holds step 5.3.

| Field of `automation` | Allowed | Default |
| --- | --- | --- |
| `mode` | `area`, `packets` | `area` |
| `max_cases_per_packet` | 1 to 20; a web packet never holds more than 3 | 5 |
| `context_window_tokens` | at least 16,000 | 128,000 |
| `max_packet_attempts` | 1 to 5 | 2 |
| `max_draft_fix_rounds` | 0 to 3, plus one when the failure moves to a later step | 2 |
| `area_turn_cap` | at least 1 | 300 |

The first turn of a packet gets a quarter of the context window. Three bytes of UTF-8 count
as one token, which is cautious for English and about right for other scripts.

| Step | Done by | Unit | What it does |
| --- | --- | --- | --- |
| 5.0 Plan | code | area | Groups the ready cases by kind, actor and screen into packets and fixes the exact spec path of every case. A packet has at most 5 API cases or 3 web cases **and** a first turn that fits a limit derived from the context window of the target model. A large case gets its own packet. One that does not fit alone fails here, before any call |
| 5.1 Atlas | code | actor and route | Takes the signed-in `aria_snapshot` and records what was designed, what was observed and the drift between them. Cached by build hash, about 12 KB per state. Detects an error page, a redirect to the sign-in, two routes that show a role the same page, and two elements with the same role and name |
| 5.2 Author | model | packet, in parallel | Reads only its cases in compact form, its part of the atlas and the signatures of the helpers. Writes the fixed spec files and a small JSON file. It may call `spec_lint`, not `spec_run` |
| 5.3 Verify | code | case | Runs the static gates, the spec twice, and the stimulus deletion. Keeps the result per case under the hash of its inputs |
| 5.4a Classify | code | group of failures | Decides `script`, `app-suspect` or `infra` |
| 5.4b Draft fix | model | one spec | Gets one failed draft, its case, the error and the page. Answers with a patch or a finding. At most 24 KB and two rounds, or three when the failure moves to a later step |
| 5.5 Assemble | code | area | Writes `work/automation/<kind>-<area>.json` and `work/mapping/` from the ledger, in the form the audit loop reads |

### Rules

- **The oracle stays the case.** The atlas helps to find an element. It never changes what
  a case expects. An action may use the observed name, and the drift goes to triage. An
  assertion about a designed text keeps the designed text, so a wrong label stays a bug.
- **No scout packet.** A first packet that explores for the others would need to guess
  from words such as "modal" or "drawer" which case is worth it, and those are words of
  one language. Packets run in parallel instead.
- **5.3 is a barrier before 5.4b.** All runs of the area finish first. The pages of the
  failures go to 5.4b only, never back to 5.2. Otherwise the input hash of an author
  packet would depend on the order of the runs, and a resumed run would repeat work.
- **One cause, one fix.** When three or more specs fail at the same locator or route, the
  atlas or the drift is the finding, not each spec.
- **Files are locked per packet.** The jail grants the author exactly its own spec files
  as `writeLiterals`, not the folder. `work/cases/<area>.json` leaves its reads. There is no
  shared helper of an area that two packets could change. See "What a packet job can reach".
- **The archive keeps the packet's files.** An attempt of a packet or of a draft fix copies
  the specs it owns (`scopedFiles` in `v2/orchestrator/archive.ts`). In `area` mode every
  attempt still copies all of `e2e/web/`; per packet that would grow with their number.
- **Two caps.** `area_turn_cap` counts the turns of all packets and draft fixes of an area,
  on top of the caps of one job, of the role and of the run. A cap that is reached ends the
  run with `paused_budget` (exit code 3).
- **`unverified` is a state of its own.** Only the orchestrator can write it, for a case
  whose rounds are used up. Such a case does not enter Stage 6, and the run ends with a
  non-zero exit code under every policy. It can never look like a pass. An automation
  manifest that cannot be read, or that breaks its schema, could hide such a case. Stage 6
  does not start then, and the exit code is `3` whatever else the run found.
- **Nine roles stay nine.** The same automation roles do the work. The role manifest is
  pinned by `v2/EVAL-PROTOCOL.md` section 2.3.
- **TokenMart stays byte for byte.** `buildAutomationPrompt` is not touched. Packets get
  prompts of their own, and `v2/test/profile-tokenmart-parity.test.ts` keeps guarding the
  old ones.

### What a packet job can reach (real)

The author of a packet and the fixer of a draft are runtime versions of `automation-api`
and `automation-web`, made for one job as `audit-rework` makes its writer. Every jail
(Seatbelt, bwrap, container) and the broker take their scope from the same role object.

| | Author (5.2) | Draft fix (5.4b) |
| --- | --- | --- |
| Writes | the pinned specs of its cases, and `work/stage5/packets/<packet>.json` | the one spec, and `work/stage5/draft-fix/<case>-r<round>.json` |
| Reads | what the automation role reads, without `work/cases/<area>.json` | the same |
| Tools | `spec_lint` | `spec_lint` |
| Attempts | `max_packet_attempts` | one per round |

Two cases of any areas that would share a file stop the stage before the first call: with
flat names, `002 list` of area `jobs` and `List` of area `jobs-001` can meet. A spec in
`e2e/web/` that names a planned case under another file name stops it too, because a run
picks specs by the case id in their header and would run both.

The answer of a draft fix decides, not the file. The code puts the old text back in any case,
compares the proposed text with it and with the first draft, and writes it only when the
guard accepts both comparisons.

### What is kept, and how a run goes on (real)

| File in the control folder | Holds |
| --- | --- |
| `stage5-ledger.json` | the result of every case under the hashes of case, spec, helpers and build |
| `stage5-drafts/<case>.json` | the draft as its author left it, the hash of what the author worked from, the state of a fix that is under way, and a finding that was reported |
| `stage5-evidence/<case>.json` | what the last failed check showed, scrubbed and marked untrusted |
| `stage5-atlas.json` | the pages per build and profile |

- A resumed run asks no author for a draft it has, checks no case whose result is current,
  and counts the rounds that were used. A crash inside a fix puts the text before it back.
- The input hash of an author covers its case, its pages in the atlas and the helpers. It
  covers no page a check has seen, so the order of the runs changes nothing.
- A new build checks accepted specs again and writes none. When nothing names the build
  (no `appBuild`, no provider value, no `inputs/app-build.json`, no web bundle), results are never taken over from the
  ledger, but an area that is done is not repeated, as Stage 6 does it.
- The job `automation-<kind>:<area>` in `state.json` is a roll-up. It carries the hash of the
  manifest, the sum of the usage and, in `aggregates`, the jobs it sums up. The audit loop,
  `spec-publish` and the stale check read it like the job of an area. Whoever adds up cost
  leaves it out (`spendingJobs` in `v2/orchestrator/state.ts`).
- Names that the pages show differently, clusters and findings of a fix reach triage in the
  evidence packet (`stage5_notes`) and the run report. No expected value changes with them.

### Two runs, with or without a fresh instance (real)

A test that passes once may depend on what an earlier test left behind.

| Target | How 5.3 runs a spec | Result |
| --- | --- | --- |
| offers a hook that starts a fresh instance | twice, each time on a fresh instance of its own | `verified` |
| shared staging without a reset, the normal case at a company | twice on the shared system | `verified-shared` |

`verified-shared` counts as accepted. It proves less, because data of other people may hide
or cause a result, so reports show it under its own name. The core never requires the hook.

The hook is `EngineOptions.ephemeralTargetProvider`:

```ts
type EphemeralTargetProvider = (request: {
  case_id: string; area: string; kind: 'api' | 'web'; purpose: 'verify' | 'stimulus-deletion' | 'diagnostic';
}) => Promise<{ apiUrl?: string; webUrl?: string; stop: () => Promise<void> }>;
```

- **Who implements it.** A bench, a test, or a customer with a container of their own. The
  core contains no implementation and knows no application. It is trusted code on the host,
  and no profile and no model can name one. The command line has no option for it yet.
- **What the engine asks for.** One instance for every run: two for the check of a case, one
  for each run of the stimulus deletion and one for the diagnostic run of a failed draft. An
  area checks one case at a time, so requests overlap only when
  several areas are worked on.
- **What the engine checks.** The egress rules of the profile, and that the instance serves
  the web bundle of the pre-flight. An application that builds its API address into the bundle
  therefore needs instances behind the same address.
- **When it fails.** An instance that does not start, is refused or serves another build is an
  infrastructure error: the stage stops, nothing is recorded about the case, and a later run
  goes on there. An instance that does not stop is a warning.

Two more options serve harnesses: `packetSpecRunner` replaces the run in the jail, and
`atlasCapture` replaces the signed-in `aria_snapshot`.

## Boundary to owner-approved repair (amendment)

`docs/adr/repair-proposals-owner-approved.md` says that repair is never a write path for a
model. The owner approved this boundary on 27 December 2026:

| | Draft (`accepted_once: false`) | Accepted spec (`accepted_once: true`) |
| --- | --- | --- |
| What it is | never passed 5.3 | passed 5.3 at least once |
| Who may change it after a failure | step 5.4b, within the guard below | `repair-proposer` proposes, the owner approves |
| Why | nobody relies on it yet; today the author does the same inside its own `spec_run` loop | its failure is a signal the team must keep |

- **The mark is sticky.** The first acceptance sets `accepted_once: true` in the ledger.
  Nothing takes it back. A new build of the application starts a new verification and
  **never** opens 5.4b again.
- **Only a proven script error is fixed.** 5.4a fails closed: whatever is not shown to be a
  script error is `app-suspect`, skips 5.4b and goes to triage. A failed setup step with a
  5xx answer or an answer outside the contract is `app-suspect` too.
- **The guard reads the syntax tree.** A draft fix may not change an expected value, a
  matcher, the stimulus event or an item id. A locator inside `expect(...)` may only narrow
  its scope. It may never point to a different element.

Everything else in that record stays as it is, and this record does not weaken it: an
accepted test never changes without the owner.

### How the guard reads that rule

- **An observed name inside an assertion.** The atlas has to have recorded the drift, and
  the check item may not state the designed name. A matcher about a state, such as
  `toBeDisabled`, only uses the name to say which element it means, so there the observed
  name is allowed. Without recorded drift, an element that an assertion does not find stays
  `app-suspect`.
- **No scope chosen by the expected value.** `filter({ hasText: 'Saved' })` in front of
  `toHaveText('Saved')` would find a match whatever else the page shows.
- **No narrower scope for a check that something is absent** (`.not`, `toBeHidden`,
  `toHaveCount`, `toBeEmpty`, `toBeVisible({ visible: false })`,
  `toBeAttached({ attached: false })`) or for a matcher that gets a list. It would pass
  more easily.
- **No element chosen by its place.** A fix may add `first()`. It may not add `nth()` or
  `last()`, also not in the stimulus.
- **A new action only before the stimulus, and never one the draft already has.** Opening a
  menu to reach a control is a repair. A second click, or a page loaded again after the
  event, does what the application failed to do. The new action also has to run where the
  draft already does something, not in a new condition, loop or function. The arguments of a
  helper stay, because they say who acts and what is sent.
- **Every event keeps its place.** Assertions, actions, requests and calls of helpers come
  again in the same order, on the same side of the stimulus and in the same condition, loop
  or function (`v2/orchestrator/stage5/spec-events.ts`).
- **An action counts under any name.** A call through a function of the file, an alias or a
  callback is an event like the action itself. What only a run could resolve is refused: a
  computed method name, `eval`, `Function`, `call`, `apply` and `bind`.
- **A name keeps its value.** A name that is declared again in an inner scope, or a list or
  an object that is changed in place, counts as a changed value wherever a check reads it.

## Measurement (bench-only)

- Runs with Track A are not pooled with runs before it, on either target. The ClearLedger
  profile, the answer of `spec_run` and the project rules changed. TokenMart prompts did
  not, but the answer of `spec_run` did there too.
- Runs with `automation.mode: packets` are a series of their own. They are never pooled
  with `area` runs, and neither is presented as the "After" of the December 2026 series
  (`v2/EVAL-PROTOCOL.md` sections 7.8 and 7.10).
- A result from a target with the fresh-instance hook is not compared with a
  `verified-shared` result as if both were the same check.
- The effect of both tracks on cost, first-pass rate and kill rate is
  `[not measured: pending owner approval]`.

## Verification of Track A

`v2/test/stage5-track-a.test.ts` starts ClearLedger, signs in through the real broker with
the demo accounts and reads the four screens behind the sign-in by their hash routes. It
runs failing and passing specs through `spec_run`, moves a credential across the cut of the
excerpt one character at a time, and repeats the assertion of `r1` on both sides of A.3.
`v2/test/cleanup-hardening.test.ts` checks the excerpt on the bench runner. No model was
called.

## Verification of Track B

`v2/test/stage5-track-b1.test.ts` uses an invented application, partly in Turkish and
Japanese, and error texts as Playwright 1.65.1 writes them. It also runs the engine with fake
roles over a manifest with an `unverified` case, and opens two pages of ClearLedger as a
visitor through the real capture.

`v2/test/stage5-track-b2.test.ts` runs the whole engine on another invented application, with
functions in place of the models: the stage up to the audit rework, pauses and crashes at every
step, clusters, the draft fix and its limits, the scopes of a packet job in the real Seatbelt
jail and in the arguments of bwrap, and `area` mode beside it. Three of its tests use a real
HTTP server, a real browser and the default runner in its jail: fresh instances with a real
strict mode error that a fix repairs, a shared target whose new build breaks an accepted spec,
and the stimulus deletion. No model was called, and no packet has been written by a model yet.

## Limits

- A route with a query inside the profile, a hashbang (`/#!/x`) or a plain anchor is not
  accepted in `target.routes`. A case may still add a query to a declared route.
- The excerpt is the start of the page. On a long page the interesting part can be missing;
  `truncated` says so, and `aria_snapshot` shows the rest.
- `spec_run` knows the credentials of the test accounts. Another secret that a page prints,
  such as a session value, is caught only when it looks like one (`scripts/redact.ts`).
- The rule of A.3 reads the source. An address that a spec computes in another way passes.
- Whether 5.4a can tell a script error from an application error often enough to be useful
  is open. When it cannot, more cases go to triage, which costs time and hides nothing.
- On a shared target a case that passes only on fresh data fails its second run at an
  assertion, so it goes to triage as a possible fault of the application. Nothing tells the
  two apart yet.
- The area cap stops new calls. Calls that are already running finish, so an area can pass its
  cap by what up to `concurrency - 1` of them spend.
- `accepted_once` belongs to the case id and stays when the text of the case changes. The new
  draft is written and checked, but a failure of it goes to triage and not to 5.4b.
- A model that answers outside the run (`pending_external`) can author packets. Its draft fix is
  skipped, and the case becomes `unverified`.
- The confinement on Linux is checked on the arguments of bwrap here, not in a running jail.

## Consequences

- `target.routes` is stricter for paths than before: `//` and `.` or `..` segments are now
  refused there too.
- Without `automation.mode: packets` Stage 5 works as before, one call per area and surface,
  with better eyes.
- A workspace can change its mode. The cost of the calls made in the other mode stays in the
  state. Specs written per area are no drafts of the packets: the stage names them and stops.
- Before a bench profile turns packets on, the bench needs its own `EphemeralTargetProvider`,
  and the owner approves the runs (`v2/EVAL-PROTOCOL.md` section 7.10).

## Amendment of 28 December 2026: Contract Slice, Failure-Time Recorder, Reach/Oracle Zones, and Non-Regression Gates

**Status:** Owner-approved (2026-12-28) following a 3-model consensus (Neon, Opus 5.6, DeepSeek V4.1 Flash) after live ClearLedger apples-to-apples testing (`r1` vs `r1-packets`) showed that blind authoring + narrow 5.4a routing solved timeouts and cache cost (`43/43` areas, `-65.8%` cache, `0` fatal timeouts) while regressing clean stability (`432/1,031` vs `859/1,031`, counting `unverified` as failure) and causal bug kills (`11/15` vs `15/15`).

**Core boundary shift (real — general-market):** Safety moves from "almost nothing may be fixed" to **"which edits are admissible (immutable AST oracle)"**. Authors (5.2) stay small and blind to execution, while receiving the customer's existing contract docs; failing unaccepted drafts receive orchestrator-recorded, value-blind diagnostics in 5.4b strictly inside the **reach** zone.

1. **5.2 Contract Slice (real):** Include bounded raw sections from customer docs / OpenAPI (`inputs/docs/`, `statement-inventory.json`) matching endpoints referenced by the packet (median ~600 tokens, budgeted inside the 25%-of-window share, hashed into `authorSha256` and 5.4b `hashPrompt`). When a customer has no API docs, omit cleanly — never run active GET probes in 5.1 (passive shape capture from Atlas page loads only). Refuse defensive multi-envelope fallback chains in `spec_lint` when a contract slice exists.
2. **Failure-Time Diagnostic HTTP Recorder (real):** Acceptance runs never use a proxy. On a failing unaccepted draft, rerun once through an orchestrator-owned loopback recording reverse proxy (loopback-bound, strict Host check, pinned upstream target, response-size capped; for web bundles that hardcode a separate API origin, proxies direct spec API calls without proxying webUrl). Record only HTTP status, redacted validation field/error keys, and 2xx JSON key/type shape trees — **masking all actual response values and Playwright `Received:` values** before 5.4b sees them. A diagnostic rerun NEVER accepts a draft and NEVER feeds 5.2.
3. **5.4a Reach vs Oracle Zones & Stricter Anti-Self-Healing (real):**
   - **Reach (goes to 5.4b):** (a) failure before the first `expectation` item (including setup items, helper throws, unlabelled setup assertions), (b) expectation failure whose trace shows an earlier unexpected 4xx/throw/missing field (value-blind), (c) stimulus refused over a field NOT stated by the case AND NOT declared valid by the contract.
   - **Oracle (`app-suspect` → Triage, never 5.4b):** 5xx, broken documented contract, or expectation failure with clean upstream.
   - **Pass-then-fail (`state-dependent`):** Always goes to Triage, never 5.4b (a real repeat-submission bug looks identical). One exception since the third Gate 1A slice: a call outside of every assertion that found more than one element (see "What the third Gate 1A slice changed").
   - **Doc-bound payload guard:** Case-stated literals are frozen. Changing a setup/stimulus payload literal is accepted ONLY when deterministically bound to a constraint in the bounded contract slice; undocumented payload rewrites are **refused** (never accepted with just a warning).
   - **Setup-item path correction:** Allowed ONLY when all 6 conditions hold: (1) contract documents the new path (if silent/absent, file drift; if old path is documented, `app-suspect`), (2) positive exact equality against case's literal `expected_value`, (3) 2xx non-truncated JSON tied to the exact call, (4) no array index, (5) every item id on assertion is `setup` in a `setup` step before stimulus, (6) not in `derived_from_items` and only assertion subject changes.
   - **Exhausted `reach` rounds:** Rollback to original author draft, keep `unverified` (counted as failure, never exported as a bug test) AND attach a triage finding note so real setup bugs are never hidden.
   - **Post-fix stimulus deletion:** Require `sensitive` (fail closed on `inconclusive` for deletable stimulus kinds).
4. **Cluster, Guard & Shared-State Fixes (real):**
   - Exclude strict-mode/ambiguity, `Received:`, setup failures, and `not_seen_when_opened` from pre-repair cluster give-up. For genuine missing-control clusters, fix one representative, prove it, apply deterministically through `checkDraftFix`, and re-verify each case individually. Harvest failure ARIA across the area for unopened modals.
   - Auto-import exact missing benign `support.ts` exports in code (no model); compare token-identical statements first in `spec-compare` so step budget is not burned on unchanged code; allow shared locator variable updates only under strict narrowing or recorded atlas drift (never absence/count matchers or shared action/stimulus variables). Separate answer-only fix turn budget.
   - Shared-target hygiene: prompt rule for runtime unique suffixes (`crypto.randomUUID()` / `Date.now()`) on free-text setup data only (never boundary/format/asserted literals).
5. **ClearLedger Ephemeral Target Provider (bench-only):** Dedicated fresh-instance provider in `v2/evals/clearledger/` strictly outside core `v2/orchestrator/`.
6. **Non-Regression Proof Gates (bench-only, `v2/EVAL-PROTOCOL.md` §7.11):** Pass **Gate 0 ($0 deterministic)** and **Gate 1 (5-area live slice with a sealed held-out area + intentional-bug self-healing check + per-area non-regression floor)** before any full 32-area run.

### What the first live slice changed (real, implemented)

The first live slice was stopped before its sealed area began. Its drafts failed in the
same way again and again: a case names the endpoint it is about, and hardly ever the calls
that sign somebody in or create the data. The author guessed the fields of those calls, and
the guard refused the repairs. Four changes follow. None of them knows an application, and
the corpus of cheating patches stays refused as a whole
(`v2/test/stage5-v2-part-b.test.ts`).

- **Endpoint index.** Behind the sections of a contract slice stands one line for every
  documented endpoint: its method and path, the fields of its request (`*` = required) and
  the fields of its answer. It holds names only. It takes at most about 600 tokens, stays
  within the budget of the slice and is a part of `slice.sha256`. A slice that shows every
  endpoint whole has none. When there is no room for all of them, the endpoints closest to
  the words of the cases come first, and the last line says how many are left. The slice of
  a draft fix also has the sections of the endpoints that the draft calls, those that were
  refused first. Classification and guard use the same choice (`calledEndpoints` in
  `v2/orchestrator/stage5/spec-calls.ts`).
- **Setup calls.** A call that only prepares the test gets one more way to change what it
  sends. Code decides which calls these are (`v2/orchestrator/stage5/setup-call.ts`):
  wherever such a call runs, it is over before the event and before the first check of an
  outcome, no outcome reads its answer, and no check wants it refused. A doubt counts as
  "this is the event". The recorded trace has to show that the application answered the call
  with 400 or 422. Then three changes are repairs: a documented required field that is
  missing, a documented required name in place of one that no document knows, and another
  value for a field that the refusal names or whose documented rule the old value breaks.
  The value may hold a time or a random part, because setup data usually does. A field that
  the case names and a value that the case states stay as they are, also under a corrected
  name. A value that the documents allow stays, too: its refusal is a finding (the next
  section says when one of two such values may change, and where a case has to name a field). When no
  document explains the refusal, the fix leaves a drift finding (recorded in
  `work/automation/<kind>-<area>.json` and surfaced in `work/report.md` / `report.json`). For the event nothing
  changed: there the rules of the doc-bound payload guard hold as before.
- **Helpers of the setup.** The comparison follows a name to its value, so a corrected
  payload inside `createExpense()` also shows up in the event that uses what the helper
  created. Wherever the comparison meets it, the rules of the setup call decide. They never
  do for an expected value: a helper whose answer a check expects stays word for word.
- **Names of the setup.** `const managerId = me.body.id` may read `me.body.user.id` when a
  document states the new place and not the old one, every good recorded answer is whole and
  shows the field there alone, the call is a setup call, and a later call needs the name. It
  is refused when an outcome looks at the value or expects it, when an item is derived from
  its check, or when the event sends it. Silence of the documents is not enough here, unlike
  for a single check. A name that only checks read is refused as well: there the path inside
  each `expect(...)` can be corrected, and all conditions of a setup check hold for it.
- **An empty answer.** The prompt of a draft fix says that everything is in the message and
  that no file is to be read. An answer that is empty or no JSON is asked for once more
  within the same round. So is a call that timed out before the first turn of the model (see
  "What a stalled provider changed" below). Any other timeout, a refused answer or any other
  error is not.

Limit: a spec that marks no event has to check its setup before its calls count as setup
calls.

### What the Gate 1A slice changed (real, implemented)

A second short live slice showed where honest repairs of a setup were still refused, and
where an author was slow or guessed. The changes follow. None of them knows an
application. For the event, for what a case states, for a case about a refusal and for every
expected value nothing changed, and the corpus of cheating patches stays refused as a whole.

- **The body of a request that a document shows only as an example.** A JSON block under a
  heading or a label such as `**Request body**` or `Request:` gives its fields, also those
  inside of a field, to the body of the endpoint and to its line in the index. A label or
  heading of the answer ends that, and "No request body" gives none. So does a table or a list
  of the fields: it is the announced body, and the example after it has to say for itself what
  it is. A line that begins with a status or with what the call returns, such as "Returns the
  created order", names an answer in any case. An example states
  nothing as required, so these names carry no `*`. The index keeps its budget of about 600
  tokens and stays a part of `slice.sha256`.
- **Pages of the packet's own cases.** An author sees the pages of the routes that its cases
  name, as the people who act in them, and not every page of every actor
  (`relevantPages` in `v2/orchestrator/stage5/atlas.ts`). Who acts is read from the rules, the
  profile and the names of the actors in the text. A route that a case names always stays;
  when nobody knows who acts, it stays for each of them. When the view of its actor is an
  error, a redirect or the page of another route, the best whole view of somebody else comes
  first. A case without a route gets up to
  three pages that show its controls or whose address speaks of its words, else a first look
  at the application, and `omitted_pages` says that there are more. The pages take at most 30%
  of the first turn and never more than 8,000 tokens. What is captured, compared with the
  design and reported as drift is the same as before.
- **More time for a slow first answer.** A call without any output ends after five minutes
  instead of four, and a job of a packet after ten minutes instead of seven. A draft fix keeps
  its five minutes.
- **Setup calls, four more repairs** (`v2/orchestrator/stage5/doc-bound.ts`,
  `draft-guard.ts`). All of them need what the section above asks for: a call that only
  prepares the test and that the application refused with 400 or 422.
  - *A refusal that names its field in passing.* Without a list of fields, the keys of its
    `details` and the whole words of its code and message count, as far as a document knows a
    field of that name. An answer that does list its fields is taken at its word instead. One
    that repeats everything that was sent names nothing.
  - *A body that the draft forgot.* A call that certainly sends none may get one. An object
    from elsewhere, a spread of it or an option that nobody knows could hold a body, so beside
    them the call stays. Only the exact name of a credential or of a caller, such as `token`,
    `tokenOf(...)` or `{ as }`, holds none: `makeUser(...)` and `{ newUser }` could. Each field of the new body has to be required by a document, or
    documented and named by the refusal. Nothing else may come with it, such as a header.
  - *Two values that do not go together.* When one error names several documented fields, such
    as `{ plan, seatLimit, seats }`, one of them may become another value that keeps
    every documented rule, although the old value kept them, too. One name is one field here:
    `INVALID_POSTAL_CODE` does not say that `shipping.postalCode` and `billing.postalCode` do
    not go together. Only one per call, also over
    several fixes, and none when another value of the request already explains the refusal. An
    error for each field, or a single field, is no such case: there a value that the documents
    allow stays, and its refusal is a finding.
  - *A value that the caller hands over.* `await addFiller(month, 600000)` is judged like the
    field it ends in, when the function belongs to the spec, only prepares the test, and every
    use of the value is a field of such a request (`v2/orchestrator/stage5/setup-argument.ts`).
    A value that also reaches an address, a check, a condition, the page, a calculation or an
    answer that is handed back stays. The same holds for the object that carries it: after
    `sentPayload = payload` a check could compare with the repaired value. And it stays when
    the function has a default for it that the old call may have used, because nobody would ask
    whether the case states that default or a document allows it.
- **Where a case has to name a field.** It keeps a field of a setup call when it names it
  where it speaks of its setup: in its title, its steps and items of the setup, or the data
  that make its outcome telling. Before, a check that mentions the field was enough, which is
  the rule and not the exception: a case about a total names the amount. A value that the case
  states anywhere stays as before. When a check speaks of a field that a fix changed, the fix
  leaves a drift finding, like one that no document explains.
- **What a check expects, through a function.** The words of a parameter never change, so a
  comparison of the words alone would pass over a caller that hands over something else. For
  every value that a check expects, the guard also compares what each caller gives
  (`givenDifference` in `v2/orchestrator/stage5/spec-compare.ts`). A call that is added takes
  nothing from the old ones, and when only a run would tell who calls, the value counts as
  changed.
- **Reach and oracle.** Two answers no longer send a failure to the wrong side. A `GET` that
  gets a 401 before anybody has signed in is the question of a page that did not know yet, and
  no refusal of the way. Between the sign-ins of two people it is one, and a new token of a
  project signs nobody in. And when the failing check reads its value from the answer of the
  event, and that answer is a 400 or 403 itself, the draft may have sent the event wrongly and
  gets a fix. This does not hold for a call after the event, for a refusal over a field or a
  value that the case states, for a case about a refusal, for a check of the status or of the
  error, or when nobody can tell which of several answers the check reads.
- **A refused event is never dropped.** When everything before the event worked and no fix gets
  past its refusal, the draft of the author comes back and the case is `failed`: triage looks
  at it, and it counts as a failure of the suite. This also holds when the draft fix is turned
  off or when a fix passes and cannot be proven. Before, such a case ended as `unverified`.
- **Two rules for authors of web cases.** A text that a case only paraphrases is looked up in
  the page. A cue without markup, such as an icon, is not turned into a sign, a CSS class or
  `role="status"` alone.

Limits:

- An application that wrongly answers the event with 400 or 403 now gets a draft fix first
  when the check reads that answer. The guard keeps the event as it is, so the case costs up to
  two rounds before it ends as `failed` and goes to triage. An event that is refused over a
  field of which the case says nothing, while the check reads another answer, still ends as
  `unverified` with a note for triage.
- The words of a refusal are compared with the names of documented fields. A message in
  another language than the names, or with a synonym, names none.
- A value is followed only through functions of the spec and only while it is handed on as it
  is. What a helper of another file does with it is not known, so it stays.
- One cross-field refusal can be right and hide a fault, for example a cap that is computed
  wrongly. The drift finding is what tells triage about it.
- A window of 32,000 tokens leaves about 2,400 tokens for pages, less of a single long page
  than before.

### What the third Gate 1A slice changed (real, implemented)

The third short live slice stopped as a whole because one spec hung, and it lost cases to
guesses about error bodies and to failures that were sent to the wrong side. The changes
follow. None of them knows an application, and none touches the guard of a draft fix
(`draft-guard.ts`, `doc-bound.ts`, `setup-call.ts`, `setup-argument.ts`).

- **The error answer that all endpoints share.** Most documents say once what a refused
  request answers, far from the endpoints: under a heading such as "Error format", "Errors" or
  "Conventions", or as a schema such as `Error` or `ProblemDetails`. The contract slice now
  brings that part along when a case names an endpoint, a refusal or a status of 400 and up.
  In Markdown it needs a JSON example or a list of its fields; a heading that does not speak of
  errors counts only with an object that can be nothing but an error, and a list of error codes
  alone is none. In an OpenAPI file it is the body that most refusals of the operations share,
  else the schema with such a name. What stands below an endpoint is about that endpoint alone.
  It takes at most 250 tokens (`MAX_ERROR_ANSWER_TOKENS`) and a quarter of a small slice, inside
  the budget of the slice. The example is never cut: without room for it only the names of its
  fields stand there. The text is a part of `slice.sha256`; other edits of a file that only
  holds this part ask for no new work. It is a help for the author and no rule: no
  classification and no guard reads it.
- **A spec cannot ask for more time than a run has.** `spec_lint` refuses, for every target, a
  `setTimeout(ms)` of a test above 60,000 ms and a pause above 10,000 ms (`waitForTimeout(ms)`,
  `setTimeout(callback, ms)`), also when the number is calculated from constants. It refuses `0`
  for a test, too, which Playwright reads as no limit. The rule is `wait-limit` in
  `v2/broker/spec-policy.ts`. A number that only a run could tell is left to the next point.
- **A spec that hangs fails alone.** When the runner stops a spec because its time is up
  (`run_timeout`), that is a failure of this one case with the text "spec run timed out", and
  the area and the stage go on. Its draft gets a fix like any other script error, unless one of
  its errors is a question about the application. Nobody runs it once more for the recorder.
  A run of the stimulus deletion that hangs is `inconclusive`. A server that does not start, a
  browser that does not come up and a connection that breaks still end the stage.
- **Reading needs an element as much as clicking does.** `textContent`, `innerText`,
  `getAttribute`, `inputValue`, `innerHTML` and the like that time out without an element are
  script errors now, as `click` always was. When the element was there, when the page shows it or
  when the page says that the application broke, the failure stays `app-suspect`. An
  `expect(...)`, a `waitFor` and a `waitForURL` may be the check of an outcome itself, so nothing
  changed for them.
- **Two elements in the second run.** A call outside of every assertion that finds more than one
  element did nothing and checked nothing, so it is the fault of its locator in the second run as
  in the first. Every assertion that fails only in the second run stays `state-dependent`.
- **A fresh instance for each run.** With `ephemeralTargetProvider` the two runs of a check no
  longer share an instance. The second one is there to find chance, not what the first one left
  behind. Without a provider both still run on the shared target (`verified-shared`).
- **At most three cases in a web packet** (`MAX_WEB_CASES_PER_PACKET` in
  `v2/orchestrator/stage5/plan.ts`). A web case costs its author pages to read and several lint
  rounds. A profile can ask for fewer with `max_cases_per_packet`, not for more. API packets keep
  their size.
- **One more rule for authors of web cases.** CSS `text-transform` changes the casing that
  `innerText` returns, so labels and table headers are read with `textContent` or compared
  without regard to case, unless the case states the exact casing.

Limits:

- On fresh instances nobody sees any more that a spec fails on what its own first run left
  behind. Stage 6 still runs it on the target of the run, where data of earlier runs may be.
- When the environment hangs for every spec without an error of the network or the browser, the
  stage no longer stops at the first one. Each case costs its time and fails alone.
- An element that the application fails to show, and that a draft reads before it checks it, now
  costs up to two fix rounds. The guard lets no fix look for something else in a check, so such a
  case can end as `unverified` instead of `failed`. It counts as a failure either way.
- An application that answers so slowly that a spec outlasts its run looks like a spec that hangs.
- A document that has its error answer under a heading in another language is found only when the
  example itself says `error` or the like.
- What these changes do to stability, bug kills and cost is `[not measured: pending owner approval]`.

### What a stalled provider changed (real, implemented)

In a live Gate 1A slice, four draft fixes of one area timed out after 300 seconds before the
model had finished a turn or called a tool. This is what the session that ran the slice
reported; the run folder was not opened for this record. A draft fix has no retry of its own,
so each of the four lost its round, and the next calls went to the same provider just as many
at a time. Three small changes follow. None of them knows an application, and none touches a
guard.

- **Fewer calls at a time while the provider stalls.** An attempt that times out with no turn
  and no tool call (`isZeroTurnTimeout` in `v2/adapters/types.ts`) halves the number of model
  calls that `CallGate` lets run at a time, down to one, before anything else happens. Four
  calls in a row that come back in time raise it by one again, up to the `concurrency` of the
  run. An answer that a gate refused counts as one that came back; a call that ran out of time
  breaks the row. Each time the number goes down, a warning in the record of the area says so.
- **One more call for a draft fix that never started — serialized through the throttled gate.**
  When a draft fix or packet author times out with zero turns and zero tool calls while another
  attempt remains, the job restores its prior prompt/errors (also across crash/resume), yields
  its `CallGate` slot, waits five seconds (`EngineOptions.zeroTurnBackoffMs`) outside the gate,
  and re-enters `CallGate` at the lowered limit (one at a time). Draft fixes share their one
  extra call with the empty-answer retry, so no round has more than two calls. A timeout with a
  turn or a tool call behind it still ends the round at once.
- **The limits are told before the first call.** Before any model call starts, the run records
  one line `capacity: ...` on `state.stage5Capacity` (the context window, the most tokens of a
  first turn, the most cases of a packet per surface, the calls at a time, and the time limits)
  so clean runs keep `Gate warnings: 0` and resumed runs do not duplicate the line. The warnings
  of an area that pauses are kept in the state now, too.

One more rule for authors came with it, for both surfaces: a date that a case means relative
to today is computed from the current UTC date when the test runs, unless the case requires an
exact date text.

Limits:

- A model that thinks longer than the time limit in its very first turn looks like a provider
  that stalls. It gets the one more call, too, and lowers the number of calls.
- The rule about dates says UTC. For an application whose "today" follows another time zone, a
  test can be a day off for some hours of the day.
- The prompt of the authors changed, so drafts that nobody has accepted yet are written again
  in a workspace that goes on after the update. Accepted specs stay.
- What these changes do to stability, bug kills and cost is `[not measured: pending owner approval]`.
