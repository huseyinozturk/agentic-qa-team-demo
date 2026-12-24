# Startup onboarding roadmap

*Owner-approved consensus plan, 23 Dec 2026. Phases 0, 1a, 1b, 1c, 1d, 2, 3,
4a, 4b and 4c are implemented. Every later phase is a decision about order and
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
| 1b | Open-world test design | real | 0 | implemented |
| 1c | Owner answers, source freshness, three-count report | real | 0 | implemented |
| 1d | Signed-in capture | real | 0 | implemented |
| 2 | Visual checks without a design; approved live baselines | real | 1c, 1d | implemented |
| 3 | Discovery before the pipeline | real | 1b, 1c, 1d | implemented |
| 4a | API call profile per screen and step | real | 1d | implemented |
| 4b | Deterministic trace-to-k6 compiler | real | 4a and an approved loopback spike (done) | implemented |
| 4c | Approved small load run; k6 export | real | 4b | implemented |
| 5 | Execution surface adapters; test id patch proposals | real | a second funded surface | deferred |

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

These rules apply when the target profile sets `test_design.enforce: true`.

- **Stated closure (real).** `v2/orchestrator/rule-closure.ts` reads from the
  cited text which actors or transitions a permission or lifecycle rule
  refuses. "Only admins can delete invoices" requires a refusal case for every
  other actor. "Admins can delete invoices" requires none: the rule names a gap
  clarification in `design.clarification_id` that asks the owner about the
  others, and a refusal case for them is rejected. "Viewers cannot" refuses
  viewers only, and `design.closure: "open"` never lifts that refusal. When a
  denial does not say what it refuses, the rule quotes it in
  `design.closure_quote` or declares itself open. A quote must be the source's
  own whole words; letter case, also of Turkish capitals, does not matter.
- **Allowed actors must match the source (real).** A phrase that names who is
  let through is compared with `allowed_actors`: "Only viewers can delete
  invoices" contradicts a rule for admins, and so does a "Yes" cell for an actor
  the rule leaves out. An actor the text lets through is never refused. Turkish
  word order counts: "Sadece yöneticiler … silebilir" and "Yöneticiler dışında
  hiç kimse … silemez" limit who acts, while "Yöneticiler sadece faturaları
  silebilir" limits what admins do and leaves the rule open.
- **Grounded actors, states and events (real).** An actor or a state must appear
  in a cited source or in the target profile (`actors`, `domain.state_sets`). An
  event must appear in a cited source: a state set does not say what may happen.
  Turkish words match through their inflection endings only, so "açıklama"
  (explanation) does not ground the state "açık" (open). A rule can cite further
  statements in `design.sources[]`, for example the sentence that closes a
  transition table.
- **No limit is lost in a split (real).** A rule needs a testable part in the
  statement it cites. A part that waits for the owner is left out of the
  technique check only when it is a clause of its own.
- **Vagueness detector (real).** `v2/orchestrator/vagueness.ts` finds verbs such
  as "manage" or "handle" and unmeasurable words such as "quickly". The vague
  part becomes a gap clarification that cites the statement and whose `asks`
  lists the standard questions: operations, actors, states and limits, or
  threshold and conditions. A wording that is split over two parts belongs to
  both. A vague part stays testable only with a `vague_exempt.reason` that
  repeats words or numbers of the source, which the design coverage report
  shows. A vague part stays informational only with a reason why it is no
  requirement, and the report marks it `informational (warning)`.
- **Language cue packs (real).** `v2/orchestrator/cue-packs.ts` holds one pack
  per language. The profile chooses with `test_design.languages`; English
  (`en`) is the default and Turkish (`tr`) is the second pack. An unknown,
  repeated or empty list is refused.
- **Schema v3 suggestions (real).** `suggest-cases` works in Schema v3 when the
  profile enforces test design or the area file already uses it
  (`v2/case-suggestions-v3.ts`). Each suggestion is checked as it will be
  promoted: merged into the area's current cases and run through the full
  Analyst gate, also in the broker's `validate_output`. An area with an older
  schema must be redone by the Analyst first. When several cases share the
  rules of one statement, each case is promoted with its own rules. The other
  parts are kept as deferred, count as uncovered in the reports, and become
  testable when their case is promoted. A model cannot defer a part itself.
- **Known limits (real).** The packs match words, not meaning. A phrase they do
  not know leaves a rule open, which costs a question; it never creates a
  refusal test. A cue word used in another sense can ask for a waiver. A denial
  that names an actor ("Viewers cannot see deleted invoices") counts as a
  refusal of the rule that cites it, even when it is about another action; such
  a rule cites a narrower statement or carries a `design_exempt.reason`. "Only
  managers", when the profile knows no manager, and "only signed-in users",
  when the rule leaves out somebody who signs in, are reported as unclear. A
  reason that repeats a word of the source can still be a weak reason, so a
  person reads the exemptions in the design coverage report.

### Phase 1c: owner answers, source freshness and an honest report

- **`owner-answers` source (real).** Approved discoveries and answered
  clarifications share one citable source, `inputs/docs/owner-answers.json`
  (`v2/owner-answers.ts`). Each entry has the statement id `OWNER-ANS A<n>`,
  its origin (`discovery` or `clarification`), the question it came from, the
  person who approved it, the date, and a SHA-256 hash of the answer. Text is
  refused when it holds control, bidi or invisible characters, and secrets are
  removed before anything is hashed or written. The prefix is reserved: no
  document, ticket or profile can use it.
- **An answer is a requirement like any other (real).** Active answers are
  statements of `inputs/statement-inventory.json`, so `source_get` and
  `source_search` return them and cases cite them by id. The strategy gate
  refuses a strategy that places an active answer neither in a group nor in
  `excluded`. The file and the inventory must agree: a file changed or deleted
  by hand stops the run before the first model call, `source_get` and
  `source_search` serve nothing from it, and no answer can be added, edited or
  revoked until `intake-requirements` has rebuilt the inventory. That rebuild
  warns about every answer that leaves the inventory.
- **A changed answer makes its cases stale (real).** Adding, editing or revoking
  an answer is one transaction over the file, the inventory, the question queue,
  the inputs fingerprint and the verify stamp; any error restores all of them
  (`v2/owner-answer-changes.ts`). Each area records the hashes of the answers
  its Analyst read. A run that skips the Analyst stops with `staleInputs` that
  name the changed answer, publication refuses the cases that cite it, and a
  pending case suggestion that cites it cannot be accepted. A revoked answer
  leaves the inventory, reopens its question, and its id is never used again.
- **Source freshness (real).** Documents and designs carry
  `status: current | stale | unknown`, in the target profile
  (`sources.docs[].status`) or with `intake-requirements --status`. Without a
  status a source counts as current. A rule, a check step or an expectation of a
  ready case that rests only on stale sources is rejected
  (`v2/orchestrator/source-freshness.ts`). One current or unknown source next to
  the stale one is enough, with a warning, so unconfirmed documents do not block
  a first run. A statement the area itself reads as informational in every part
  states no requirement and is not such a second source. A clarification may
  cite a stale source, to ask whether it still applies.
- **Onboarding question queue (real).** Every open gap clarification of a project
  workspace becomes one question in
  `<controlDir>/onboarding-questions.json` (`v2/onboarding-questions.ts`). The
  same question asked again keeps its id and its answer; one the cases no longer
  ask is dismissed by the orchestrator. A question is answered only while the
  active answer it names was given to that question; one that points at another
  question's answer is open again. The questions do not enter the Findings
  Inbox and do not start triage, so forty of them do not stop a first run whose
  specs are green. Conflicts between sources still go to triage and the inbox.
  `smoke-only` is unchanged.
- **Open questions hold a release (real).** Under the release hard gate the exit
  code is `2` while a question is open. It is `3` when the queue, the cases or
  the owner answers cannot be read, when damaged metadata leaves it unclear
  whether the workspace keeps a queue, or when the workspace path is a symlink:
  no owner answer settles that, so it is an infrastructure problem, and the pull
  request, chat and tracker messages say so. Deleting or
  emptying the queue file hides nothing, because the current cases are read again
  (`v2/exit-codes.ts`, `v2/decision-delivery.ts`).
- **Three-count onboarding report (real).** The run report and the PRD analysis
  separate **verified against a requirement**, **observed only** and **awaiting
  owner answer** (`v2/report.ts`). A passing case is verified only when it is
  ready, its checks map to its spec, at least one of its rules or expectations
  cites a source that is `current`, and none rests on stale sources alone. A case
  that rests on `unknown` sources, with or without stale ones, may run but is
  observed only, like every other passing case, testability debt and
  informational document parts. A queue that cannot be read is reported as
  unknown, never as zero; a bench workspace keeps no queue and reports zero.
- **Commands (real).** `onboarding-questions` lists the queue,
  `answer-question` answers one question, and `owner-answers` lists, edits
  (`--edit`) and revokes (`--revoke`) answers.
- **Known limits (real).** The queue recognizes a question by its content, so a
  question the Analyst words differently is a new one, even when the old one was
  answered. Any change of the answers file reopens every area on the next run,
  because the whole folder `inputs/docs/` is hashed; the answer hashes only
  decide which cases are refused. A revoked entry does not record who revoked it.
  The inventory lists only active answers, so removing a revoked entry from the
  end of the answers file by hand is not noticed and its number can be given out
  again; the recorded answer hashes still keep cases written for the old text
  stale.
  An approver name is what the caller passes, not a verified identity.
  Publication does not wait for open questions, only a release run does.

### Phase 1d: signed-in capture

- **Signed-in sessions (real).** Page snapshots and visual captures sign in as
  an actor of the target profile, so screens behind a sign-in stop looking like
  the sign-in page. The discovery crawl (Phase 3) and the route profile of
  Phase 4a use the same entry point: `runSignedInWorker` in
  `v2/orchestrator/capture-session.ts`; its jail side is
  `v2/broker/capture-auth.ts`.
- **`auth` in the target profile (real).** The section is optional and says how
  to sign in, never with what: credentials come only from the actor's
  `user_env` and `secret_env`. `api-cookie` posts them as JSON and keeps the
  session cookie. `api-json` does the same and puts the returned token where the
  application reads it (`local-storage`, `session-storage` or `cookie`). `form`
  fills in the sign-in screen. Paths are relative to the surface's `base_url`.
  Unknown and prototype keys, addresses of other sites, hidden characters and
  text that looks like a secret are refused, and no error repeats a value.

  ```yaml
  auth:
    mode: api-cookie
    login_path: /login
    signed_in_marker: { testid: app-shell }
    default_actor: viewer
    request: { surface: api, path: /api/session, user_field: email, secret_field: password }
  ```

- **A proven sign-in or an error (real).** `signed_in_marker` names an element
  that only signed-in users see. The capture first opens `login_path` as a guest
  and stops when the marker is already there. After the sign-in the requested
  page must show the marker and must not be the sign-in route, both before and
  after the capture. An unknown actor, a missing variable, a refused or
  unreachable sign-in and an ended session are errors; none falls back to a
  guest page.
- **Nothing of the session is kept (real).** Each capture signs in anew, in the
  runner jail, with a private folder outside the workspace and the control
  folder that is removed whatever happens. The session lives in the browser's
  memory. Credentials, cookies, storage tokens and authorization headers are
  collected during the capture and replaced in the snapshot, the telemetry and
  every error, first in the jail and again on the host. A screenshot masks every
  element that shows one of them, also URL-encoded or escaped for JSON or HTML.
- **The page is not trusted (real).** Its storage is read through the browser and
  never through the page's own scripts, and an error never repeats what the page
  throws. A page that answers HTTP 400 or higher is not signed in, even when it
  shows the marker; the same holds when the application refuses a `POST` during
  a form sign-in. No page or frame may leave the application's origin, and
  during the sign-in no script may send data to an origin other than the
  application and the API surface of the profile.
- **Where to ask for it (real).** `aria_snapshot` takes `actor` in a project
  whose profile has an `auth` section, and its tool description lists the
  actors. `as: "customer"` works only with a `default_actor`. A screen in
  `screens.json` takes `actor`, and the report says who it was captured as.
  `visual-check --allow-remote-target` reaches a host that the target profile
  allowlists, through the run's proxy. The guest screens of a project use the
  profile's web address and its egress rules too. The bench tool contract is
  unchanged.
- **Known limits (real).** Single sign-on at another site, sign-ins in two steps,
  one-time codes and tokens that an application keeps only in memory are not
  supported. Frames from other sites stay empty in a signed-in capture. A form
  sign-in fails when any other `POST` of the application is refused meanwhile,
  and so does the capture of a page that the server delivers with HTTP 404, as
  some static hosts do for client-side routes. A script that puts the
  credentials into the address of a `GET` to another origin is stopped only by
  the network rules of the jail. An application that wraps its token in JSON inside the browser
  storage needs the `form` mode. A session value is recognized by its name or
  its shape: a short value under a neutral name is not, and neither is a value
  drawn into an image or a canvas or split over several elements. The account
  name is a credential, so it appears as a placeholder in snapshots and as a
  masked box in screenshots. Other personal data on a signed-in screen is not
  masked: use test accounts, and `mask_selectors` before a screenshot goes to an
  external comparison. The testability stage still reads pages as a guest. The
  capture was tested against applications on `127.0.0.1`; a real remote
  environment is `[unverified]`.

### Phase 2: visual checks without a design

- **`screens.json` version 2 (real).** Every screen says in `design_status` what
  its design is worth: `current`, `stale` or `none`. A `current` screen needs a
  `design_ref`, a `stale` one may keep it, and with `none` it is refused.
  Version 1 files work as before: every design in them is current, they get the
  three checks they had, and `design_status` is refused there.
- **`$0` hygiene without a design (real).** Every screen of a version 2 file gets
  the broken-image, overflow and blank-page checks, also without a current
  design. Two checks are new: console errors, uncaught exceptions included, and
  responses with HTTP 5xx, given as method, path and status. All of them are
  advisory findings in `report.json` and `report.md` and change no exit code.
  Allowlisted remote targets work since Phase 1d.
- **The page writes those messages (real).** The capture replaces every session
  value that the browser holds, for a guest too. The host then removes query
  strings and whatever looks like a secret, makes one line of the text and cuts
  it (`v2/visual-page-text.ts`). Bodies and headers are never recorded. A
  comparison adapter gets the number of console errors and 5xx responses, not
  their text.
- **Approved live baselines (real).** `visual-baseline approve` takes the
  screenshot of the latest `visual-check` and stores it under
  `<controlDir>/visual-baselines/` with its hash, its approver
  (`human:<name>`), the time, an optional app build and the route, viewport,
  masks and actor it was captured with (`v2/visual-baselines.ts`). The
  screenshot must be the one the report names, and `screens.json` must still
  declare the screen the same way. The command never writes into
  `inputs/visual-refs/`, and no visual check creates or updates a baseline.
  `visual-baseline list` shows every baseline and whether a comparison would
  accept it.
- **What a screen is compared with (real).** A `current` design is compared as
  before. A `stale` design is never handed to a comparison. A `stale` or `none`
  screen is compared with its approved live baseline; without one Step 2 skips
  it at `$0` (`skipped_no_current_reference`) and the hygiene findings stay.
- **Fail closed (real).** A picture that nobody approved, changed bytes, a
  symlink, an invalid manifest, or a baseline approved for another route,
  viewport, masks or actor ends the comparison with exit `3` before anything is
  captured. This holds for every approval in the store, also of a screen that is
  not compared or no longer declared. Approving the screen again repairs a changed or outdated baseline; a
  manifest that cannot be read has to be deleted first.
- **Live-baseline rubric (real).** A separate rubric for the vision model
  (`LIVE_BASELINE_RUBRIC` in `v2/visual-compare.ts`) asks only whether the
  screen regressed visually. Every report that used a baseline says that wrong
  business data, for example a wrong price or text, and defects that were
  already on the baseline are outside this check. The design rubric is
  unchanged. The `$0` skip of identical pictures, the budget, the cross-family
  rule and the owner approval for external adapters hold for baselines too.
- **A baseline proves no requirement (real).** Visual findings and baselines
  never raise the verified count of the onboarding report.
- **No new npm dependency (real).** `pixelmatch` and `pngjs` are not added. A
  structural comparison (accessibility tree and element boxes) with the
  installed Playwright is not part of this phase; it stays a feasibility item:
  `[unverified]`.
- **Known limits (real).** The live-baseline comparison ran only with the
  in-memory fake; whether a vision model finds regressions with this rubric is
  `[not measured: pending owner approval]`. An approver name is what the caller
  passes, not a verified identity, and an approval covers the picture in the
  report, whether or not the person opened it. A secret that is short, unknown
  to the browser and written without a name can stay in a console message, and a
  long harmless id is removed. Other personal data in console messages is not
  removed: use test accounts. The browser itself logs a failed request as a
  console error, so one 5xx response usually gives two findings. Errors that
  appear after the screenshot are not seen. There is no command that removes a
  baseline: delete the picture and its manifest entry by hand.

### Phase 3: discovery before the pipeline

- **Standalone module (real).** `v2/discovery/` runs before the pipeline and
  only on demand: `discover --workspace <dir>`. It calls no model, starts no
  role, and no run, gate or exit code waits for it. A run that is refused or
  fails exits `3` and leaves the ledger as it was. The comparison and the ledger
  do not know what observed a surface, so another kind of application needs an
  observer of its own and nothing else.
- **A crawler that only opens pages (real).** The jailed browser starts at `/`,
  at the routes of the profile and at up to 50 pages the documents name, and
  follows links (`v2/discovery/crawler-worker.ts`). It never clicks, types or
  submits. The browser has no network of its own: the worker's request guard
  (`v2/discovery/request-guard.ts`) fetches what it allows, so a beacon, a
  WebSocket or a popup goes nowhere. Allowed are the one document the crawler
  asked for, and scripts, style sheets and data read with `GET` or `HEAD` from
  the application, its API and the allowlisted hosts. A page that sends a form,
  opens a frame or navigates on its own is stopped, and a redirect is judged like
  any other address.
- **Deny-list (real).** An address or a link text that names a sign-out, a
  deletion, a payment or another action is reported and never opened, in English
  and Turkish, also when it is percent-encoded or written with full-width or
  invisible characters (`v2/discovery/routes.ts`). The name of an icon counts as
  a link text. One dangerous link closes the route for the whole crawl: no other
  link to it is followed, and it leaves the queue. A code file is judged by the
  folder it is in, never by its own name.
- **Limits (real).** `--max-routes` (30, at most 200), `--max-depth` (3, at most
  10) and `--max-duration-ms` (60 seconds, at most 5 minutes; the browser start
  and the sign-in come on top). A crawl that reached a limit says so, and what it
  did not see is not called gone. Hosts follow the target profile: a remote one
  needs `--allow-remote-target`, https and `target.allow_hosts`, and is reached
  through the run's proxy only.
- **As a guest or as an actor (real).** `--actor <name>` crawls in the signed-in
  session of Phase 1d. The request guard also judges the sign-in, by the rules of
  the crawl. Only in mode `form` may the page send a `POST`, from the moment the
  form is filled in until the page leaves the sign-in route. The entry page
  proves the session before and after the crawl; when it ended in between, or when
  the entry page leads outside the base path, there is no result.
- **An inventory, not page content (real).** The result holds routes, HTTP
  status, titles, headings, names of controls and field labels. What a field
  holds is never read. Session values are replaced in the jail, for a guest too;
  a page whose session values cannot be read counts as failed and nothing of it is
  kept. The host accepts only the exact structure and cleans every text again.
  Everything is `observed_only`; there is no field for an expected value.
- **Schema intake (real).** `--schema <file>` reads OpenAPI 3.x, Swagger 2.0 and
  GraphQL SDL as an inventory of operations and parameter names
  (`v2/discovery/schema-intake.ts`). Examples, defaults, enums, responses and
  descriptions are never read into the result. A symlink, a file over 5 MiB, a
  broken or empty description, a prototype key and a file inside the workspace or
  its control folder, by any path, are refused; a reference to another file is
  counted, not followed. Of a server address only the path counts, and a variable
  in that path gives no path. `--no-crawl` reads descriptions only; the addresses
  of the application then come from the enabled surfaces of the target profile.
- **Three-way comparison (real).** Each item is `in_docs_and_app`, `only_in_app`
  or `conflict` (`v2/discovery/diff.ts`). Addresses, operation names and the
  statement inventory decide this without a model. Text on a page never does. An
  outdated document documents nothing.
- **Separate ledger (real).** Findings live in
  `<controlDir>/discovery-ledger.json` (`v2/discovery/ledger.ts`), not in the
  Decision Inbox, and no role can read them. `discovery-ledger` lists them. An id
  is made of the route or operation, never of page text, so a decision stays with
  its item. An item turns `stale` only when a complete run proves it gone, and a
  dismissed item opens again only when its class, its presence or its parameters
  change. The ledger records whether an item was `seen` or `missing`: an observer
  that missed it never counts as one that still has it.
- **A person promotes a finding (real).** `decide-discovery --status approved
  --statement "<text>"` turns the person's own sentence into an `owner-answers`
  entry with the origin `discovery`, in one transaction with the statement
  inventory and the ledger. Nothing that was observed is copied into it. The
  answer is the truth: revoking it makes the item pending again. `--status
  dismissed` changes the ledger only. A bench workspace takes no approval.
- **Hard rule (real).** Discovery never supplies an `expected_value`. The Analyst
  gate rejects a rule, a case, a check item or a clarification that names a
  discovery id, `discovery:...` or the ledger in any field, even when the
  inventory was edited by hand to hold it (`v2/orchestrator/gates.ts`). Only the
  quoted text of a statement part is left out, because its words are the
  document's own. The strategy gate rejects the same names as inputs. The word
  "discovery" alone is ordinary prose.
- **Its own lines in the report (real).** The run report shows the numbers of the
  ledger in a separate section without any page text. They never change
  *verified against a requirement* or the other two counts.
- **Known limits (real).** The deny-list knows words: a link that changes
  something with a `GET` under a neutral name (for example `/orders/7/ship`) is
  opened, so crawl a test environment. It also closes harmless routes: a "Cancel"
  link to `/orders`, or a link to `/orders?action=delete`, keeps `/orders` closed
  for the rest of the crawl when it is not open yet. A sign-in form that posts to
  an address with such a word, for example `/login/submit`, cannot sign in. While
  the form is being sent, a script of the sign-in page can send a `POST` of its
  own to the application or its API. What appears only after a click, such as a
  menu, a tab or a dialog, is not seen, and one record speaks for all records of
  a route. Images, event streams, WebSockets and service workers are not loaded,
  so a page that needs them shows less. An application that answers HTTP 200 for
  every address hides a documented page that is gone. A route also counts as
  documented when one statement uses all words of its address; the reason in the
  ledger says so. It never means that the page behaves as documented. A full web
  address in a document counts only on the application's own origin or after an
  HTTP method. The gate recognizes a citation, not a value that a person copied
  by hand. A signed-in crawl fails when its entry page sends a form or opens a
  refused address while it loads. Other personal data in headings and names is
  not removed: use test accounts. An approver name is what the caller passes, not
  a verified identity. The crawl was tested on macOS against applications on
  `127.0.0.1`; a crawl of a real remote staging environment is `[unverified]`.

### Phase 4: performance as its own module

The folder is `v2/perf/`, opt-in. It is **not** a functional surface adapter and
not a role: an adapter proves check items one by one, a load test measures latency
distributions against a threshold. Forcing one into the other would break
1-to-1 traceability.

**4a, `perf-profile` (real)**

- **Beside the pipeline (real).** `perf-profile --workspace <dir>` watches one
  journey and saves `<journey>.trace.json`, `.profile.json` and `.profile.md` in
  `<controlDir>/perf/`. Everything in them is `observed_only`. No gate reads
  them: no exit code of a run, no inbox and none of the three counts depends on a
  profile. The run report shows them in a section of its own, as numbers. The
  command exits `0` when a profile was saved, whatever it found, and `3` when it
  was refused or failed. No model is called.
- **A list of routes (real).** `--route <path>` (repeatable), or without it the
  routes of the target profile. A jailed worker (`v2/perf/profile-worker.ts`)
  opens each route from a blank page and watches it for 1 to 5 seconds. It never
  clicks, types or sends a form. The request guard of Phase 3 fetches `GET` and
  `HEAD` reads from the application, its API and the hosts of the profile, and
  refuses the rest; a refused call is listed as `blocked`. `--actor <name>` opens
  the routes in the signed-in session of Phase 1d; a failed sign-in or a session
  that ended on the way gives no result. Every call is `unattributed`, with no
  item id, whatever its address looks like: nobody checked anything.
- **A spec (real).** `--case <case-id>` or `--spec <file>` runs a project spec
  unmodified in the runner jail, behind the same preflight and egress rules as an
  ordinary run. A preload (`v2/perf/spec-attach.ts`) listens to every Chromium
  context and intercepts nothing; a reporter (`v2/perf/spec-reporter.ts`) notes
  when each check, step and action ran and keeps only the check item ids, never a
  title. A spec that does not pass still gives a profile, with a warning.
- **Which check item a call belongs to (real).** By the time the call started,
  in this order (`v2/perf/attribute.ts`):
  1. Inside a `test.step` whose title names one item: that item. Of nested steps
     the innermost one counts.
  2. Else inside the window of an `expect` whose message names one item. The
     window ends when the check ends. It begins with the last action before the
     check (a click, a navigation), never before the end of an earlier check or
     step that names an item. Without an action in between it begins with the
     check.
  3. Else `unattributed`; so is a call in the windows of two different items.

  An id counts only when it belongs to the case of the spec and, when the case is
  saved in the workspace, exists there. An unknown kind of Playwright call counts
  as an action, which makes a window shorter: a call is rather left without an
  item than given to a wrong one.
- **Redaction before the disk (real).** Header values, query values, fragments
  and bodies have no field in a trace: it holds names, sizes, times, status and
  paths. The jailed process keeps the calls in memory, replaces every credential,
  cookie, token and storage value it knows, and prints the rest to a pipe. The
  host replaces them again, accepts only the exact structure, refuses prototype
  keys and cleans every text (`v2/perf/redact-trace.ts`). Then a file is written.
  When the session values of a page cannot be read, its calls are not kept. A
  window of a spec that closes itself takes its session storage with it, so such a
  spec gives no profile at all.
- **A spec run writes no file (real).** Its jail can write nothing in the
  workspace, no result folder is created there, and it has no output folder, only
  the browser's private temporary folder. A trace, a video, an archive or a
  storage state would hold headers and bodies, and a spec can switch them on by
  itself: `--trace=off` does not overrule `test.use({ trace: 'on' })`. Such a spec
  is refused with that reason. Downloads are switched off, also for a spec that
  asks for them.
- **The copy of `--out` (real).** It goes to a file outside the repository, the
  workspace and its control folder; the profile itself is always in
  `<controlDir>/perf/`.
- **Five patterns (real).** `v2/perf/analyze.ts` compares the calls of one route
  and one step. `duplicate_call`: the same method, address, query values and body
  within 1 second. `n_plus_one`: a list, then at least 3 different records of one
  path template. `waterfall`: at least 3 calls that each began within 100 ms after
  the one before ended. `polling`: the same read at least 3 times in a regular
  rhythm. `large_payload`: 512 KiB or more (`--large-payload-bytes`). Paging, a
  retry after a failure, also at regular intervals, and a refused call are no
  finding.
- **Caveats in the result (real).** The JSON and the Markdown both say that React
  StrictMode repeats calls in a development build, that one run is no
  measurement, and that attribution is about time.
- **Known limits (real).** Attribution says when a call started, not what caused
  it: a timer of the page that fires inside a window counts for that check.
  Without a saved case, any id with the prefix of the case is accepted. In a spec
  only Chromium contexts are watched. Calls of the test's own `request` client and
  the frames of a WebSocket are not recorded. A spec that writes a file is refused,
  and one that opens a file it downloaded ends there, with a warning. A route
  profile fetches on the page's behalf and
  without a cache, so its durations are rough and a redirect of a script or a data
  call is not listed separately. Polling that is slower than the time a route is
  watched, or that an action interrupts, is not seen. Records that are addressed by
  a name or by `?id=` are not recognized as N+1. In a spec run, the decoded size of
  a compressed answer is unknown and only its size on the wire counts. A path
  segment that looks like a key is withheld also when it is harmless, and one of
  20 or more letters that reads as camelCase words is kept. The session storage
  of a spec's page is read for the origin the page shows last: a value that only
  another origin, a frame of another origin or a blank window kept there is
  replaced when a header, a cookie, a form or the shape of the value gives it
  away, and not otherwise. Tested on
  macOS against applications on `127.0.0.1`; a profile of a real remote staging
  environment and a run in the Linux jail are `[unverified]`.

**Loopback spike, 24 Dec 2026 (bench-only)**

Owner-approved, `$0`, on `127.0.0.1` with Playwright 1.65.1 and k6 v2.0.0 on
macOS. It answers the two questions that were open before 4b.

*Trace to check item: works, by the rule above.*

- A preload given to Node with `--import` reaches Playwright's forked worker, so
  neither the spec nor its config changes. The clocks of the browser and the test
  differed by about 1 ms; the rule allows 2 ms.
- In a spec with four items, 10 of 11 calls got the right item: a navigation and
  the calls it set off, a click, a search field that waits 150 ms before it calls,
  and a `POST` with a delayed `GET` inside a `test.step`. The 11th was a timer of
  the page after the last check, and it stayed `unattributed`.

*Replay with 1 virtual user and 1 iteration: works.*

- k6 ran one iteration and exited `0`. `--summary-export` gives counts, durations,
  failures and checks as JSON. In `http_req_failed` the number called `fails`
  counts the requests that did **not** fail.
- `http.batch` sends calls at the same time, by default at most 6 to one host.
  `--batch` and `--batch-per-host` lower that; `--batch-per-host 1` sends them one
  after the other.

*What 4b and 4c must respect.*

- **Exit `0` means "it ran", not "it passed".** A failed check, a failed request
  and an exception in the script all exit `0`. A crossed threshold exits `99`, an
  aborted test `108`, a script error `107`, an invalid configuration `104`. The
  verdict must come from thresholds and the summary.
- **Later sources win:** a `--config` file, then the options in the script, then
  `K6_*` environment variables, then command line flags. `K6_ITERATIONS=5` raised
  a script's 1 iteration to 5. `K6_DURATION` and `K6_STAGES` replaced it
  altogether; `K6_DURATION=2s` sent 100 requests. `K6_VUS` with `K6_ITERATIONS`
  raised the number of users.
- **Flags hold the cap.** `--vus 1 --iterations 1` won over all of these variables
  and over `duration` and `scenarios` in the script. So a wrapper removes every
  `K6_*` variable from the child's environment and always passes its caps as
  flags. It never relies on the options in a script.
- **The host's environment is visible to a script** in `__ENV` by default.
  `--include-system-env-vars=false` with `-e NAME=value` limits it.
- **`--out json` is unsafe.** Every line of it repeats the full address of a call
  with its query values. Only the summary may be saved.
- **A blocked address does not fail a run.** With `--blacklist-ip` the calls were
  stopped and the exit code was still `0`.
- `k6 inspect --execution-requirements` shows the resolved number of users and the
  duration without running the script, and it also follows `K6_*`. It accepts no
  `--vus` or `--iterations`, so it cannot show the effect of the flags.

**4b, `perf-synth` (real)**

- **From a trace to a script (real).** `perf-synth --workspace <dir> --journey
  <id>` reads `<controlDir>/perf/<id>.trace.json` and writes a k6 script and a
  meta file below `<controlDir>/perf/scripts/`. It costs `$0`, and no model writes
  any part of a load script. The same trace, rules and `--batch-per-host` give the
  same bytes, so the hash in the meta file identifies the script. The script holds
  no host, no credential and no date.
- **Which calls are sent (real).** `v2/perf/replay-plan.ts` decides it once, for
  the script and for the check. Left out, and counted in `excluded_calls`: calls
  that were `blocked`, `aborted` or `pending`; static files (scripts, styles,
  pictures, fonts, media, manifests); streams (`eventsource`, `websocket`); and
  calls to a host the profile does not name, because nobody may load a third
  party. Everything else is sent, also a call that failed and each hop of a
  redirect. An incomplete trace is refused.
- **Parallel calls (real).** Calls of one journey step that each overlapped with
  all others are one wave and become `http.batch`. A call that waited for any of
  them starts the next wave. `--batch-per-host` (default 6, from 1 to 20) limits
  how many run together. Every call has the tags `wave`, `seq` and
  `path_template`, and `item_id` only when a spec run gave it one.
- **Values come from rules (real).** A trace holds no values, so a person writes
  `perf-correlations.json` (`v2/perf/correlations.ts` describes the format). An
  extraction reads a variable from an earlier answer: from JSON, a header, a
  cookie, or by a pattern. A binding fills a path segment, a query parameter, a
  header or a body with a variable, an environment variable or a harmless
  constant. The sign-in is taken from `auth.request` of the target profile or from
  `auth` in the file; the credentials are read from the environment at run time.
- **One missing rule stops the compiler (real).** A hidden path segment, a query
  parameter, a header the application set, or a body without a rule ends it with
  exit code `3`, a list of all open values, and no script. The same holds for a
  variable that is read later or in the same wave, for two rules that fill one
  place, for a rule that fits no call or that a more exact rule replaces at every
  call, and for an extraction whose path template fits several calls: `from_seq`
  names the one to read.
- **The rules file holds no secret (real).** Tokens, cookies, credentials of the
  test accounts and any constant for a name such as `password`, `x-api-key` or
  `pinCode` are refused, and the message does not repeat them. The text of a
  pattern is read without its syntax, so `(?:)` or `[a]` hides no token, and a
  pattern that can backtrack without an end is refused. Links, prototype keys and
  names, unknown fields, files over 256 KiB, and a file inside the workspace,
  where an agent could have written it, are refused too. Only a body may hold a
  line break or a tab.
- **The check with 1 virtual user (real).** `--verify` replays the script once and
  compares it with the trace: count (in total and in each wave), method, path
  template, status class and order. Calls inside a parallel wave are compared as a
  set. One difference gives exit code `3` and `fidelity_verified: false`, whatever
  k6 returned. Without `--verify` the script is saved as `not_run`. Compiling
  again resets the result, so Phase 4c can trust `passed` for exactly this hash.
- **How k6 runs (real).** `v2/perf/k6-runner.ts` follows the findings of the
  spike: every `K6_*` variable is removed, the caps are flags, the script sees
  only its own variables, and there is no `--out`. k6 runs in the runner jail,
  which shows it the script and an empty folder, not the workspace. The facts come
  back on a pipe behind a random prefix, without addresses, header values or
  bodies, and nothing but the script is written to the disk. A k6 program inside
  the workspace or its control folder is refused. A remote target needs
  `--allow-remote-target` and goes through the egress proxy.
- **Known limits (real).**
  - *Credentials on this computer.* k6 gets them with `-e`, so other processes of
    the same computer can read them in its arguments while the check runs.
  - *Constants.* A short secret under a harmless name looks like any other
    constant and is not recognized. Neither is a secret that somebody hides in a
    pattern on purpose, for example with optional characters between its parts.
  - *What cannot be compiled.* Multipart bodies, withheld names, and paths that
    were cut or withheld whole. A sign-in form (`auth.mode: form`) needs an explicit `auth` rule.
  - *What the trace does not tell.* Of a query name that was sent twice only one
    is known. A redirect of a data call in a route profile is not listed. The
    script has no thinking time between waves.
  - *What the check does not see.* Whether the calls of a batch really overlapped,
    and which record a call was about: two calls that differ only in an id look
    the same. A `304` of the browser's cache is expected as `2xx`.
  - *Recorded ids.* A path such as `/api/orders/42` that was not hidden is sent as
    recorded unless a rule replaces it, so every virtual user would ask for the
    same record.
  - *Cookies.* A `Secure` cookie is not sent to a plain HTTP address on loopback.
  - *Where it ran.* Tested with k6 v2.0.0 on macOS against applications on
    `127.0.0.1`. k6 in the Linux jails and a replay against a real remote staging
    environment are `[unverified]`. The CI workflow does not install k6: without it
    the replays are skipped, and only the refusals, the plan and the comparison
    are tested.

**4c, `perf-run --approval <id>` (real)**

Four commands beside the pipeline: `perf-approve`, `perf-approvals`, `perf-run` and
`perf-export`. They cost `$0`, call no model and are no role, no gate and no
surface. Each exits `0` on success and `3` when something was refused or failed.

- **A person approves one script (real).** `perf-approve --workspace <dir>
  --journey <id> --by human:<name> --max-vus N --max-duration-s N --max-rps N
  [--expires-at <ISO time>]` accepts only a script whose bytes have the hash of its
  meta file and of its passed check. The approval records that hash, the scheme,
  host and port of each surface in the check (`target_origins`), the limit of
  parallel calls, the three caps, the person and the time. Nobody is the default
  approver. The command says how many requests one run can send and which calls can
  change data. A script that was compiled before `target_origins` existed needs
  `perf-synth --verify` once more.
- **The ceilings are low on purpose (real).** An approval allows at most 10 virtual
  users, 60 seconds and 25 requests per second (`SMOKE_CEILINGS` in
  `v2/perf/types.ts`). A larger load belongs on the customer's infrastructure.
- **An approval goes stale by itself (real).** `perf-run` asks everything again: a
  script, a check, a recording or an address that changed since the approval stops
  it. A recording that changed or is gone stops `perf-approve` and `perf-export` too.
  `perf-approvals` lists every approval with the answer that `perf-run` would give
  now. `--revoke <id>` takes one back for good, and its id is never used again.
- **An edit by hand is noticed (real).** `<controlDir>/perf/approvals.json` has a
  hash in each entry, and the ids follow the order of the entries. A raised cap, a
  removed entry, a link, a prototype key or a broken file stops all commands that
  read it, and none of them repairs the file.
- **`perf-run --approval <id>` (real).** `--vus`, `--duration-s` and `--rps` default
  to the caps of the approval and can only be lower. Each surface must have exactly
  its approved scheme, host and port: the web and the API address cannot be swapped,
  which would send credentials and writes to the wrong host, and `https` cannot
  become `http`. A remote target also needs `--allow-remote-target` and goes through
  the egress proxy. A credential or a `QA_PERF_VALUE_*` value with a line break is
  refused. Everything that can be refused is refused before k6 starts, so nothing is
  sent.
- **One load run at a time (real).** Two at once would add up to more than one
  approval allows, so a run marks the workspace with its process number in
  `perf/runs/.running`. The mark of a process that is dead is taken away, by one run
  at a time (`.running.reclaim`); a mark that cannot be read, a link and the mark of
  a living process stop the command. A run takes away only the mark it made.
- **The caps hold against the environment (real).** They are flags, every `K6_*`
  variable is removed, and k6 gets an empty home folder in the runner jail.
  Afterwards the numbers of k6 are compared with the caps again. Measured with k6
  v2.0.0 on loopback: the flags for users, duration, requests per second and
  parallel calls won over each `K6_*` variable that was tried, but they did not
  stop `K6_OUT`, `K6_LOG_OUTPUT`, `K6_CONSOLE_OUTPUT` and `K6_SUMMARY_EXPORT` from
  writing files, or `K6_HTTP_DEBUG` from printing requests with their query values.
  So removing the variables is as necessary as the flags.
- **Exit code `0` of k6 is no verdict (real).** A run counts as `completed` only when
  at least one journey ran to its end, a request was sent, at least one check passed,
  every answer had the recorded status class and every cap held. Otherwise it is
  saved as `failed` with its problems, and the command exits `3`. Without a request
  k6 does not say how long it ran, so the clock of the command does.
- **What is saved (real).** `<controlDir>/perf/runs/<run-id>.json` and `.md`, and a
  copy with `--out <file.md>`: journeys, requests, failed requests, checks, latency
  (min, average, median, p90, p95, max), effective requests per second, the caps
  and the approval, all `observed_only`. The script prints one line of numbers and
  the runner reads only the named ones, so no address, header or body can get into
  a report. What k6 prints is never shown.
- **`perf-export --journey <id> --out <new-dir>` (real).** Writes the checked script
  byte for byte, `manifest.json` with its hashes and hosts, `env.example` with the
  names of the variables and no value, and a `README.md`. A test runs the command
  of that README. The folder must be new or empty, outside the repository, the
  workspace and its control folder, and not behind a link. Load, stress and soak
  tests are then the customer's, with the approval of whoever owns the target.
- **Known limits (real).**
  - *Who approved.* The name is what the caller passes, not a verified identity.
    The hash of an entry is a checksum and no signature: whoever can write in the
    control folder can write an approval.
  - *Time.* `--duration` ends the start of new journeys. Running ones get up to 30
    more seconds, which no flag of k6 changes, so a run can take longer than its cap.
  - *Requests per second.* The first request does not wait, so one second can have
    one request more than the cap. The cap also hides how many requests the
    application could serve, and the latency leaves out the time a call waited.
  - *Data.* Every journey signs in again and repeats its writes with the recorded
    ids, all users with one test account. Use a test environment.
  - *Failed requests.* k6 counts every answer of HTTP 400 or higher, also one that
    the recording had. The checks compare with the recording.
  - *Credentials on this computer.* As in 4b, other processes can read them in the
    arguments of k6, now for the whole run.
  - *An exported script.* Nothing of this phase protects it any more: the caps, the
    variables and the approval are up to the person who runs it.
  - *Where it ran.* Tested with k6 v2.0.0 on macOS against an application on
    `127.0.0.1`. k6 in the Linux jails and a run against a real remote staging
    environment are `[unverified]`. The CI workflow does not install k6, so the real
    runs are skipped there; approvals, refusals and exports are tested.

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
| 2 | A baseline without an approval, with changed bytes or for another declaration is refused; a stale design is never compared as current; on-screen instructions change no result; a clean comparison clears no hygiene finding; no baseline raises the verified count |
| 3 | A case that takes `expected_value` from discovery is rejected; sign-out, delete and form submission are never triggered, on pages where an ordinary browser does trigger them; route, depth, host and time caps hold; page text cannot change a decision; no session value or credential reaches the inventory or the ledger; a linked, oversized or broken schema or ledger is refused; an unconfirmed discovery changes no count and no exit code |
| 4a | No secret reaches the disk, not even for a moment while a profile runs; a spec that asks for a trace, an archive or a storage state is refused; a standalone trace is never attributed to a check item; a refused sign-in gives no profile of the guest page; a spec that reads the environment and a remote target without the flag are refused; an ordinary page gives no finding; a profile changes no count, exit code or inbox |
| 4b | A dynamic value without an extraction rule stops the compiler and no script is written; a rules file with a secret, a link, a prototype key or a variable that is not known yet is refused; the same input gives the same bytes; a script that differs from its trace in count, method, path template, status class or order fails the 1-user check, also when k6 exits `0`; `K6_*` variables cannot raise that check and the script sees no other variable of the host (with a real k6, where it is installed); a script changes no count and no inbox |
| 4c | A run without a matching approval, script hash and origin of each surface is refused before anything is sent, also when the web and the API address are swapped or `https` becomes `http`, as is a cap above the approval or the ceilings; a script that never passed its check, or whose recording changed, cannot be approved, run or exported; of several runs that find the mark of a killed one, only one starts; an approval that was edited, revoked or expired allows nothing; exit code `0` of k6 with no journey, a failed check or a broken cap is a failed run; an environment variable cannot raise a cap or make k6 write a file (with a real k6, where it is installed); no secret reaches the disk, not even for a moment while a run goes on; an export holds the same bytes and no value of a variable; approvals, runs and exports change no count and no inbox |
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
- A project with thin documents gets questions instead of invented refusal
  tests. The number of open questions grows with the gaps in the documents, and
  a release waits until the owner has answered all of them.
- An outdated document counts like a current one until somebody marks it
  `stale`. Nothing detects that on its own, so ask for the status of every
  document when a project starts.
- Each phase is a separate change with its own review. Nothing here approves a
  live model run, a crawl of a customer's system or a load run.

## Revisit conditions

Change the order when real applications show that calls cannot be attributed to
check items reliably (the loopback spike found that they can), or when a second
execution surface is funded.
