# Stage 5 in packets: small calls to the model, verification in code

*Owner decision of 27 December 2026. Track A is implemented. Of Track B, the modules and the
guard rails around `unverified` exist; the engine does not call the modules yet.*

## Context

Stage 5 writes the automated tests. Today one call to one role writes, runs and debugs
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
| The profile section `automation` | **real** | implemented; `mode: packets` has no effect yet |
| The code of 5.0, 5.1, 5.4a, 5.5, the ledger, and the prompts of 5.2 and 5.4b | **real** | implemented, not connected to the engine |
| The runs of 5.3 and the calls to the model in 5.2 and 5.4b | **real** | decided |
| `unverified`: refused from a role, left out of Stage 6, never exit code 0 | **real** | implemented |
| `verified-shared`: two runs on a target without a reset | **real** | ledger, manifest and report implemented; the runs decided |
| An optional hook of the target that starts a fresh instance | **real** | decided |
| The implementation of that hook for ClearLedger and TokenMart | **bench-only** | decided |
| `accepted_once` and the guard of step 5.4b | **real** | implemented, not connected to the engine |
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

## Track B: packets (modules implemented, not connected)

The optional profile field `automation.mode` is `area` (the default, as today) or
`packets`. It does not follow `test_design.enforce`. Until the second part of Track B the
engine does not read it: a profile with `packets` is valid and still runs per area.

| Field of `automation` | Allowed | Default |
| --- | --- | --- |
| `mode` | `area`, `packets` | `area` |
| `max_cases_per_packet` | 1 to 20 | 5 |
| `context_window_tokens` | at least 16,000 | 128,000 |
| `max_packet_attempts` | 1 to 5 | 2 |
| `max_draft_fix_rounds` | 0 to 3, plus one when the failure moves to a later step | 2 |
| `area_turn_cap` | at least 1 | 300 |

The first turn of a packet gets a quarter of the context window. Three bytes of UTF-8 count
as one token, which is cautious for English and about right for other scripts.

| Step | Done by | Unit | What it does |
| --- | --- | --- | --- |
| 5.0 Plan | code | area | Groups the ready cases by kind, actor and screen into packets and fixes the exact spec path of every case. A packet has at most 5 cases **and** a first turn that fits a limit derived from the context window of the target model. A large case gets its own packet. One that does not fit alone fails here, before any call |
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
  shared helper of an area that two packets could change.
- **The archive keeps the packet's files.** Today every attempt copies all of `e2e/web/`
  (`v2/orchestrator/archive.ts`), which would grow with the number of packets.
- **Two caps.** Turns and tokens are limited per packet and per area, so many small calls
  cannot add up unnoticed.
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

### Two runs, with or without a fresh instance (real)

A test that passes once may depend on what an earlier test left behind.

| Target | How 5.3 runs a spec | Result |
| --- | --- | --- |
| offers a hook that starts a fresh instance | once on a fresh instance, then again on the same one | `verified` |
| shared staging without a reset, the normal case at a company | twice on the shared system | `verified-shared` |

`verified-shared` counts as accepted. It proves less, because data of other people may hide
or cause a result, so reports show it under its own name. The core never requires the hook.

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
  (`v2/EVAL-PROTOCOL.md` section 7.8).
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

## Verification of the Track B modules

`v2/test/stage5-track-b1.test.ts` uses an invented application, partly in Turkish and
Japanese, and error texts as Playwright 1.65.1 writes them. It also runs the engine with fake
roles over a manifest with an `unverified` case, and opens two pages of ClearLedger as a
visitor through the real capture. No model was called, and no packet has been written by a
model yet.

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

## Consequences

- `target.routes` is stricter for paths than before: `//` and `.` or `..` segments are now
  refused there too.
- Track B follows in two parts: first the modules for the plan, atlas, ledger, classifier
  and guard, then their connection to the engine with end-to-end tests. Each part gets an
  independent review.
  The first part is done.
- Until the second part Stage 5 works as before, one call per area and surface, with better
  eyes.
