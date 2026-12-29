# Stage 5 Safe Page Visibility, Guarded Reach Repair, API Grounding, and Stage 7 Area Sharding

- **Status:** Locked Expected Specification (pre-implementation contract, code-grounded revision)
- **Date:** 2026-12-29
- **Scope:** Core orchestrator and broker (**real** customer-product capability) + **bench-only** Gate 1 verification criteria
- **Depends on:** `docs/adr/stage5-packet-decomposition.md`, `docs/adr/95pct-detection-loop-and-stimulus-gates.md`, `docs/real-world-adoption.md`
- **Revision note:** Every `EXP-*` item below was cross-checked against the code at commit `c0c273e`. Corrections to the first draft are listed in Section 5. Safety invariants are labelled `SAFE-n` (the earlier `INV-n` labels collide with a tracker-key pattern blocked by `./scripts/privacy-check.sh`).

---

## Context

### 1. Purpose and Product Boundary (**real**)

Commercial customer applications include responsive desktop/mobile navigation, overlays (modals, drawers, dialogs, menus), multi-role authorization scopes, persistent shared staging without reset hooks, and both small-context (`32k`–`128k`) and large-context models.

The core product invariant is:

> **Observation enriches reach and structural precision, never the expected oracle.**
> A test author or repair step may inspect how the UI and API are structured (controls, landmarks, overlays, responsive visibility, allowlisted test IDs, non-secret actor scope tags declared by the customer), and must **never** weaken, rewrite, or adapt the test case's expected outcome to match broken application behavior.

Two derived rules apply to every package:

1. **Pre-failure only.** Any structural fact that is allowed to *unlock* a repair must come from the Step 5.1 Atlas (captured before the failing run) or from the case itself. Failure-time page snapshots may be shown to a fixer as evidence but never unlock a guard relaxation.
2. **No worse than today on exhaustion.** When a new rule routes a failure that is `app-suspect` today into a repair attempt, an exhausted repair must end exactly where today's code would have ended it (`failed` → triage), never in a quieter state.

All core mechanisms below are **real** and target-agnostic: no application names, routes, labels, or benchmark quirks in `v2/orchestrator/`, `v2/broker/`, or `v2/profile.ts`, and **no new `profile.project === '<bench>'` branches**. The only bench-related promise is preserving TokenMart parity (`profile-tokenmart-parity.test.ts` `20/20`, untouched). Any benchmark-specific verification harness stays outside core `v2/` and is explicitly marked **bench-only**.

---

## Decision

### 2. Non-Negotiable Safety Invariants (Must Never Regress)

Every expected contract below is subordinate to these invariants.

- **SAFE-1 (No `NOT_FOUND_IN_ASSERTION` repair):** A missing-element assertion failure (`expect(locator).toBeVisible()` / `element(s) not found`, `classify.ts` `NOT_FOUND_IN_ASSERTION`) without pre-recorded, case-silent Atlas label drift **must** remain non-fixable (`mayFix === false`). `draft-guard` **must** keep refusing target-element replacement inside `expect(...)`.
- **SAFE-2 (No live `getComputedStyle` leakage):** Neither the Step 5.1 Atlas nor Step 5.4b failure evidence may carry per-element computed-style values. Today the only `getComputedStyle` call is `v2/visual-capture-worker.ts` (visual telemetry booleans, never shown to authors or fixers). That stays the only call site.
- **SAFE-3 (No oracle copying from `observed`):** Step 5.2 prompts must forbid using `atlas.observed` (or any new Atlas field) as the source of an **asserted value**: numeric totals, counts, permitted RBAC action sets, status values, success/error banner text, or option lists. Observed wording may be used **only to locate or act on** elements. This *replaces* (not supplements) the current paraphrase rule at `stage5/prompts.ts:126`, which today tells the author to assert observed wording.
- **SAFE-4 (Tightened `statedBy` drift lock):** `draft-guard` must refuse a `drift` rename of any control name that the case states anywhere in the step: the referenced items' `text` / `expected_value` (today), plus `step.expected`, `step.ui_targets[].name`, and case-level `ui_targets[].name`. This applies to **every** matcher. The current `STATE_MATCHERS` bypass (`draft-guard.ts:443`, `stated: STATE_MATCHERS.has(matcher) ? [] : ...`) is removed.
- **SAFE-5 (Strict network quarantine on overlay probes):** While any Step 5.1 overlay probe is armed, only `GET`, `HEAD`, and `OPTIONS` sub-resource requests may continue (allowlist, not a denylist). Every other method, every main-frame navigation, every popup, every new WebSocket, and every service-worker registration is aborted, so shared customer staging without reset hooks is never mutated through the browser.
- **SAFE-6 (No `draft-guard` weakening on absence/negative/count checks):** Scope changes stay refused when `narrow === false` (`.not`, `ABSENCE_MATCHERS`, `mayExpectAbsence`, list arguments; `draft-guard.ts:442`, `spec-compare.ts:865`). `.filter({ hasText: expected })` and `findsExpected(...)` refusals (`spec-compare.ts:806`) never relax. `DraftFixInput.drift` stays Atlas-only (`driver.ts:657-658`, `driftFindings(atlas, ...)`); failure-time snapshots never feed it.
- **SAFE-7 (Small-context `32k` & TokenMart parity):** At `automation.context_window_tokens: 32000`, the Turn-1 ceiling is `32000 × TURN1_WINDOW_SHARE (0.25) = 8,000` tokens = **24,000 bytes** (`BYTES_PER_TOKEN = 3`, `stage5/shared.ts:40`). The Atlas share at `32k` is `min(MAX_ATLAS_TOKENS = 8,000, ceil(8,000 × 0.3)) = 2,400` tokens ≈ **7,200 bytes**. Existing budget tests stay green unmodified: `stage5-v2-part-a.test.ts` (616-639, 724-727), `stage5-track-b1.test.ts` (271-300, 1231-1237), `stage5-v2-part-b.test.ts` (2563-2568). `v2/prompts.ts` stays untouched (`profile-tokenmart-parity.test.ts` `20/20`). `./scripts/privacy-check.sh` exits `0`, with zero secret leakage in prompts, Atlas, or failure evidence.
- **SAFE-8 (Honest denominators):** No new path may move a case out of a stability, coverage, or kill denominator. `unverified`, `not-automated`, held-back, skipped, and contested `missing_need` cases count as failures.

---

## 3. Locked Expected Specifications (Acceptance Contracts)

Each `EXP-*` item defines exact, mechanically testable behavior. Where code locations are named, they are the anchors as of `c0c273e`.

### Package 1 — Stage 7 `triage-drafter` Area Sharding and Deterministic Merge (**real**)

Current facts this package builds on:

- Stage 7 is inline in `runPipeline` (`engine.ts:3260-3375`) as one `runJobWithGate({ jobId: 'triage-drafter', outputPath: 'work/triage.json' })`.
- The jail is built from the **role's** `reads`/`writes` (`roles.ts` `resolveShardReadScope` / `resolveShardWriteScope`). `contextFiles` only feed the prompt and `inputHash`.
- Clarifications and missing-feature decisions only *wake* triage. The model finds them by reading `work/cases/` and `work/testability.json`.
- `NOT_REACHED_FILE = 'work/evidence/stage5-not-reached.json'` has no area field. It is context only ("do not cite").

The contracts:

- **EXP-P1-01 (Structural fast path, no bench branch):** Stage 7 runs the existing monolithic `'triage-drafter'` job **unchanged** (same job id, role spec, prompt bytes, `contextFiles`, gate options, and `work/triage.json` bytes for the same model output) whenever the sharded mode is not selected (EXP-P1-02).
  - The mode is decided only from the shard plan, never from `profile.project`.
  - `profile-tokenmart-parity.test.ts` does **not** cover triage. Parity is therefore pinned by a new golden test: for a single-mode fixture, the `buildTriagePrompt(...)` output and the gate options are byte-identical to a snapshot taken from the pre-change code.
  - All 21 existing test files that reference `'triage-drafter'` pass unmodified. This includes `day10-repair-fresh-triage.test.ts` and its exact reopened set `['triage-drafter','auditor:cart','auditor:triage','repair-proposer:cart']`.
- **EXP-P1-02 (Deterministic sharded mode and shard plan):**
  - **Selection:** sharded mode is selected iff `failingCases.length > MAX_TRIAGE_SHARD_CASES` (default `20`, a named constant in core).
  - **Sticky mode:** the selected mode is recorded once per run as `state.triage_mode: 'single' | 'sharded'` at the first Stage 7 of that run, and reused by every later reopen in the same run (repair approvals, resumes). This keeps inbox `dec-draft-*` ids and spending records stable.
  - **Area of a case:** the area whose `work/cases/<area>.json` defines it.
  - **Area shards:** areas sorted lexicographically, one shard per area that has failing cases, clarifications (after the existing `queuesQuestions` filter), or missing-feature decisions assigned to it.
  - **Split chunks:** an area with more than `MAX_TRIAGE_SHARD_CASES` failing cases splits into chunks of sorted `case_id`, with shard ids `<area>.<n>` (`n` ≥ 1). Areas are lowercase kebab-case (`schemas.ts:398`) and cannot contain `.`, so chunk ids never collide with a real area.
  - **Missing-feature decisions:** a decision belongs to an area shard iff all of its `blocks_cases` are in that area. Decisions spanning areas or blocking no case go to the global shard `global.0`. That shard exists only when non-empty; it starts with a letter (the audit `finding:` regex at `gates.ts:1371` requires that) and contains `.`, so it can never be an area name.
  - **Clarifications** are attributed by the `work/cases/<area>.json` file they come from.
  - **Not-reached entries** are filtered by case-to-area membership into the owning area shard's not-reached slice. The global shard receives none.
- **EXP-P1-03 (Strict per-shard Read/Write confinement through a derived RoleSpec):**
  - **Job key:** each shard runs as `triage-drafter:<shardId>` with a **derived RoleSpec** built like `withDesignGuideRead` (`engine.ts:533-537`). The jail uses the derived reads/writes. Passing narrower `contextFiles` alone is insufficient and is a contract violation.
  - **Derived reads** are exact file paths only:
    - the shared metadata files `inputs/environment.json`, `inputs/env-capabilities.json`, `inputs/source-hierarchy.md`, `work/watch.json`, `inputs/tracker/all-tickets.json`;
    - for area shards, `work/cases/<area>.json`;
    - for every shard case, `work/evidence/<caseId>.json` and `work/evidence/<caseId>.aria-snapshot.md`;
    - the orchestrator-written slices `work/triage-shards/<shardId>/testability.json` (only that shard's missing-feature decisions, replacing the shared `work/testability.json`, which would leak every area's decisions and cause duplicate bug drafts) and `work/triage-shards/<shardId>/not-reached.json` (only when non-empty).
  - **Derived writes:** exactly `work/triage-shards/<shardId>/triage.json`.
  - **Subset check:** every derived read and write path must be inside the role manifest's grants. `v2/roles.yaml` `triage-drafter` gains `work/triage-shards/` in both `reads` and `writes`, and nothing else changes in that entry. `auditor:triage` reads stay unchanged, so it never sees shard files.
  - **Downstream consumers:** auditor, report, repair-proposer, and export read only `work/triage.json`. Shard files persist only to enable `$0` resume.
  - **`validate_output` scoping:** the per-shard `gateContext` passed to the `validate_output` MCP tool carries the shard's failing cases and the shard read scope. The model's self-check and the gate therefore agree.
- **EXP-P1-04 (Per-shard + merged fail-closed gates):**
  - **New gate option:** `checkTriageGate` gains an optional `readScope?: readonly string[]` in `TriageGateOptions`. Today the scope is hard-wired to `triageDrafterReads()` on the default `roles.yaml` (`gates.ts:1126-1133`). When the option is absent, behavior is byte-identical to today.
  - **Per-shard gate:** runs with `failingCaseIds = shard cases`, `readScope = derived reads`, and the existing options (`currentExecutionId`, `caseExecutionIds`, `caseDefinitions`, `requireObservedQuote`, `statementIds`, `ticketKeys`, `missingTestIdCases ∩ shard`). It additionally refuses, in sharded mode only:
    - a draft whose `failing_cases` are not all shard cases;
    - a draft whose cited evidence file belongs to a case outside the shard (a draft evidence-owner check that does not exist today, `gates.ts:1300-1332`).
  - **Merge** (pure function, no model):
    - `findings` sorted by `case_id`, zero duplicates, zero missing failing cases;
    - drafts concatenated in sorted shard-id order, keeping each shard's own order;
    - each `drafts[].id` rewritten to `${shardId}.${draft.id}`, and any duplicate after namespacing fails the merge;
    - every intra-shard reference to a draft id rewritten consistently;
    - no semantic deduplication across shards (a deliberate, deterministic trade-off; the auditor sees both).
  - **Merged gate:** after merge, the full `checkTriageGate(merged, allFailingCases, ...)` with the default read scope and `validateTriageOutput` (`v2/schemas.ts:1063-1127`) both run fail-closed on `work/triage.json`.
  - **Atomicity:** if any shard exhausts `max_retries` or the merged gate fails, Stage 7 fails closed. No partial `work/triage.json` is written.
  - **Unchanged:** `checkAuditGate(scope: 'triage')` stays as is. It only requires `findings_checked > 0` when findings exist, and this spec claims nothing more from it.
- **EXP-P1-05 (Zero double-counting, stale detection, targeted reopen):**
  - **Roll-up record:** `state.jobs['triage-drafter']` records `status: 'done'`, `outputPath: 'work/triage.json'`, the global `executionId` (`report.ts:718-727` depends on it), `outputHash`, and `aggregates: [...shardJobIds]`. `spendingJobs` (`state.ts:266`) and the report job rows (`report.ts:927`) then exclude it.
    - Because the mode is sticky, the `runJobWithGate` cleanup that deletes an aggregate record under the same id (`engine.ts:1150`) never fires on a roll-up within a run.
    - If a mode change ever happens across runs, the earlier spending record is preserved as `triage-drafter-earlier[-n]`, mirroring `driver.ts:1497-1503`, so budget history never resets.
  - **Shard staleness is per shard, not global.** A shard is reused iff:
    - `status === 'done'`;
    - its output exists;
    - its `inputHash` matches (derived reads' contents + prompt + provider + model);
    - its `shardExecutionKey` matches: `sha256` of the sorted `[caseId, caseExecutions[caseId]]` pairs of the shard's cases.
    It must **not** compare the global `executionId`, because `reopenRepairTransition` replaces that id on every repair (`repair-transition.ts:218-223`) and would otherwise reopen every shard.
  - **Repair reopen:** in sharded mode, `approveRepairProposal` reopens today's set (`'triage-drafter'` roll-up, `repair-proposer:<area>`, `auditor:<area>`, `auditor:triage`, `'auditor'`, conditional `testability-judge:post-flow`) **plus** `triage-drafter:<area>` and every `triage-drafter:<area>.<n>` of the repaired area. It adds `triage-drafter:global.0` only if a global missing-feature decision blocks a case in that area. All other shards are reused at `$0`. In single mode the reopened set is exactly today's.
  - **Budget:** the per-role `role_token_cap` (`engine.ts:654-660`) applies to the **sum** over shards. A shard that would breach it pauses Stage 7 through `runPool`'s existing pause semantics (`engine.ts:322-356`). No merge happens until every shard is done.
  - **Concurrency:** shards run through `runPool(items, max(1, opts.concurrency ?? 2), worker)`.
- **EXP-P1-06 (250-failure scale proof):** A deterministic `FakeAdapter` test with `250` failures across `32` areas (including one area with `45` failures, which splits into `.1`/`.2`/`.3`, plus one cross-area missing-feature decision) must:
  - merge into a byte-identical `work/triage.json` across two runs whose shard completion order is shuffled;
  - pass the merged `checkTriageGate` and `checkAuditGate(scope: 'triage')`;
  - have zero draft id collisions;
  - report usage equal to the exact sum of the shard records, with the roll-up excluded;
  - after a simulated repair approval in one area, reopen only that area's shards and run zero tokens for the others;
  - after a kill mid-pool, resume only the incomplete shards.

---

### Package 2 — Safe Live Page Visibility & Three-Tier Collision Matrix (**real**)

Current facts:

- `aria-worker.ts` runs inside the runner sandbox (`broker/aria.ts:165`, 120 s cap). It returns the full-body `ariaSnapshot()` (≤ 60,000 chars) plus a **flat, sorted list of `data-testid` values** with no tag, role, or region.
- No viewport is set, so the Playwright default `1280×720` applies.
- `atlas-capture.ts:34` drops `testids`.
- `Stage5Atlas.version` is the literal `1` (`atlas.ts:64-71, 252`). The cache key is `app_build_sha256` + `profile_sha256` only.
- `page_sha256` drives alias, sign-in, and unknown-route detection.
- The guest capture path has **no** request interception and does not block service workers. The signed-in path only locks origin during sign-in (`capture-auth.ts:276-300`).

The contracts:

- **EXP-P2-01 (Allowlisted, value-blind test-ID regions; structural control metadata):**
  - `atlas-capture.ts` keeps the worker's test-ID output instead of dropping it.
  - **Worker:** `aria-worker.ts` is extended to emit, for each element carrying `data-testid`, `{ testid, tag, role, name }`, where `role`/`name` are the computed ARIA role and accessible name.
  - **Atlas filter:** the Atlas keeps a region only if all of the following hold:
    1. `policyAllowsTestId(locatorPolicy(profile), testid)` (`orchestrator/locator-policy.ts:118`). Note that this filters nothing under the default `app-facts` or `all` modes, so it is not the safety mechanism.
    2. The testid passes a **value-blind shape check**: no run of ≥ 3 digits, no hex/UUID run of ≥ 8, no `@`, and not `looksLikeSecretLiteral` (`profile.ts:475`). Data-carrying ids such as `row-1234` are dropped.
    3. Its role is a landmark/scope role (`navigation`, `main`, `banner`, `contentinfo`, `complementary`, `region`, `dialog`, `alertdialog`, `form` (named), `table`, `grid`, `list`, `tablist`, `menu`, `toolbar`).
  - **Cap:** at most `MAX_ATLAS_REGIONS = 40` per state, sorted by `(role, testid)`.
  - **Form controls** record `controls_meta: [{ role, name, tag, type, required, aria_attr_names: string[] }]`.
    - **Locked edge case:** option values, option labels, and option counts are **not** recorded. Option lists are data (status sets, RBAC choices) and would be an oracle-copy source (SAFE-3). Input values for `selectOption` come from the case's `input_values`.
  - **Scrubbing:** every string passes `scrubbed()`/`safeLine()` (`stage5/shared.ts:89-98`).
- **EXP-P2-02 (Responsive delta through real mobile emulation, within budget):**
  - **No viewport resize.** `setViewportSize` keeps `isMobile=false`, `hasTouch=false`, and the desktop UA, and misses width read only at mount.
  - **Mobile capture:** after the desktop capture, the worker opens a **second context in the same browser** with `viewport 375×667, isMobile: true, hasTouch: true, deviceScaleFactor: 2`. It is seeded from `desktopContext.storageState()` (no second sign-in), loads the same URL with the same origin checks, and runs under the SAFE-5 quarantine from its first request.
  - **Delta:** `responsive_delta = { mobile_only, desktop_only }`, two arrays of `(role, folded name)` sorted lexicographically. Each array is capped at 40 entries; any cut is marked `truncated: true`.
  - **Failure:** the pass is time-boxed by `MOBILE_PASS_TIMEOUT_MS = 25_000`. On timeout or error, `responsive: 'not-captured'` is recorded and the page's desktop state is unaffected (never a page-level failure).
  - **Slice emission:** `atlasSliceForPacket` emits the delta only if it is non-empty **and** either (a) a packet case's text matches a generic viewport vocabulary (`mobile`, `viewport`, `responsive`, `breakpoint`, `small screen`, `<n>px`), or (b) a packet case's `ui_targets` names a control that appears in the delta.
  - **Hashing:** mobile data never enters `page_sha256`.
- **EXP-P2-03 (Network-quarantined, deterministic, read-only overlay probes):**
  - **Ordering:** probes run only after the page snapshot and `session.confirm()` have succeeded, so a probe can never fail the page capture.
  - **Quarantine install:** `context.route('**/*')` is registered after the origin lock and calls `route.fallback()` (never `route.continue()`, which would bypass `lockToOrigin`) for allowed requests. It aborts:
    - every method other than `GET`/`HEAD`/`OPTIONS`;
    - every main-frame navigation request;
    - sub-resource `GET`s whose path matches a generic mutation vocabulary (`logout|signout|sign-out|delete|remove|approve|reject|archive|unsubscribe|export|download|mark-?read`).
    In addition: `context.routeWebSocket('**', ws => ws.close())` blocks new WebSockets, `serviceWorkers: 'block'` applies on the guest path too, popups (`context.on('page')`) are closed, dialogs are dismissed, and downloads are refused.
  - **Trigger candidates** (deterministic):
    - visible, enabled elements with role `button`/`combobox`/`menuitem`/`tab`/`link` carrying `aria-haspopup`, `aria-expanded="false"`, or `aria-controls` pointing to a `dialog`;
    - excluding `type=submit`, any button inside a `<form>` without explicit `type="button"`, any `href` that navigates, and any accessible name matching a generic destructive vocabulary (`delete|remove|sign out|log out|approve|reject|submit|pay|confirm|cancel|archive|send`).
    The "first data-row detail trigger" from the first draft is **removed**: it is data-dependent, non-deterministic on shared staging, and side-effect prone (mark-as-read).
  - **Probe run:** candidates are sorted by `(role, folded name, DOM index)` and the first `MAX_OVERLAY_PROBES = 3` are taken. Each probe is time-boxed by `OVERLAY_PROBE_TIMEOUT_MS = 4_000` (total ≤ 15 s).
  - **Captured structure only:** `{ trigger: { role, name }, container: { role, name, testid? }, controls: [{ role, name }] }`, sorted and capped at 40 controls. There is **no `text_excerpt`**: application text inside overlays is an oracle-copy source. After capture, `Escape` is pressed. If the container is still visible, probing stops for that page (no further triggers).
  - **Discard rules:**
    - If a probe triggered any aborted request, its record is kept but flagged `writes_blocked: true`, and its controls are dropped, because blocked writes can render fake error toasts (oracle poisoning).
    - If the URL, origin, or `signed_in_marker` changes after probing, all overlay data for that page is discarded (`overlays: 'discarded'`) and the page state is kept.
  - **Hashing and cache:** overlay data never enters `page_sha256`. The Atlas schema version bumps `1 → 2`, so `loadAtlas` rejects v1 caches (`atlas.ts:252`); without the bump, v1 caches lacking overlay and mobile data would be served.
    - **Accepted one-time cost:** the bump changes `atlasSliceForPacket().sha256`, hence packet `input_sha256`/`authorSha256` (`driver.ts:786`), so finished packets re-author once.
  - **Determinism test:** two captures of the same fake page with shuffled async render order produce byte-identical overlay records.
- **EXP-P2-04 (Three-tier collision detection, folded like Playwright):**
  - **Parser:** `aria-page.ts` gains a **new** function `namedNodesWithScope(snapshot)`, an indentation-stack parser returning `{ role, name, scopes: [{ role, name }] }`. Scope roles are the landmarks `navigation`, `main`, `banner`, `contentinfo`, `complementary`, `region`, `dialog`, `alertdialog`, and named `form`, plus the structural scopes `table`, `grid`, `row`, `list`, `menu`. The existing `namedNodes` output stays byte-identical, because alias and sign-in detection depend on it.
  - **Folding** matches Playwright's default `getByRole` name matching: whitespace-collapsed, case-insensitive. The existing `non_unique_controls` field stays as is (unfolded) for compatibility.
  - **Tiers**, computed across desktop + mobile + overlays per state:
    1. `exact_duplicates`: same `(role, folded name)` with `count > 1`, each listed with its innermost scope. Guidance: scope by landmark, testid region, or row; never bare `{ exact: true }`.
    2. `substring_collisions`: a `(role, name)` whose folded name is a strict substring of another same-role folded name. Guidance: `{ exact: true }`.
    3. `cross_role_text_collisions`: a folded text present on ≥ 2 nodes of different roles (including `text` lines). Guidance: no unscoped `getByText(...)`.
  - **Slice:** only collisions involving a packet case's `ui_targets` or relevant pages are emitted.
- **EXP-P2-05 (Value-blind CSS/a11y guidance, oracle-copy rule rewrite, `.first()` gating, prompt budget):**
  - Zero computed-style values in Atlas or failure evidence (SAFE-2).
  - **Conditional CSS lines:** `stage5/prompts.ts` adds them only when a packet case mentions a CSS property, a hex or RGB color, a font weight, a pixel length, or a focus indicator. The lines cover Chromium `toHaveCSS` canonical formats (`rgb(r, g, b)` / `rgba(...)` converted from case-stated hex, numeric `font-weight`, `px` lengths) and relational assertions for qualitative rules (`not.toHaveCSS('outline-style', 'none')`).
  - **Paraphrase rule rewrite** (`prompts.ts:126`, SAFE-3): observed wording may locate and act. A paraphrased text is asserted by role or region presence plus `toContainText` with case-stated key terms only. Numeric totals, counts, permitted action sets, status values, banner texts, and option lists are never taken from `observed`.
  - **`.first()` advice** (`prompts.ts:125`): emitted only when `!locatorPolicy(profile).forbid.has('nth')`, and phrased as a fallback for actions *after* landmark/testid scoping fails. It is never offered on any assertion.
  - **Budget:**
    - The net new **unconditional** static author-prompt text is ≤ 900 bytes (counted by `packetPromptOverheadTokens`, `prompts.ts:150-156`).
    - Conditional lines are counted by the ceiling check, and the existing fixtures must not newly raise `PromptTooLargeError` or `CaseExceedsContextBudgetError`.
    - New Atlas sections are fitted by `put()` **before** `observed`, in priority order: collisions → overlays → responsive delta. Omitted sections are reported in the slice's omission list.

---

### Package 3 — Matcher Lint, Classification, `draft-guard`, `spec-compare`, and Cluster Hardening (**real**)

Current facts:

- `FailureClass = script | state-dependent | app-suspect | infra` and `mayFix = class === 'script'` (`classify.ts:25-42`).
- `phase === 'before-oracle'` already routes to `reach` regardless of class (`classify.ts:248`).
- The phase anchor is the **first statement naming an `expectation` item** (`verify.ts:294-341`). There is no "Step 1 screen-load" concept.
- Action timeouts:
  - "locator resolved to …" (hidden, disabled, covered) → `app-suspect` (`classify.ts:177`);
  - "not found" → `script`, fixable at any phase (`classify.ts:183`).
- `valueBlind` is set but **read nowhere**. Fix evidence is masked for every verdict (`driver.ts:1188-1192`).
- `keepsFailure` already exists, tied only to `eventRefused` (`driver.ts:342, 959, 1271, 1310`).
- `failed` specs are exported, run in Stage 6, reach triage, and run in the kill-matrix. Only `unverified` is held back (`unverified.ts:109`).

The contracts:

- **EXP-P3-01 (Unknown Playwright matchers & locator methods; table-defined replacement only):**
  - **One allowlist:** a single core constant `PLAYWRIGHT_MATCHERS` (generic, locator, page, and API-response matchers of the pinned Playwright version) and `PLAYWRIGHT_LOCATOR_METHODS`, shared by lint, classification, and guard. Its home is `mapping-ast.ts` (an `AstRuleId` static finding), surfaced by `spec_lint` (`broker/tools.ts:80`, `runSpecLint`). Static findings already become `class: 'script'` via `verify.ts:181-192` → `classify.ts:217`.
  - **Lint:** a call to a non-allowlisted matcher (e.g. `toBeInvalid`, `toBeSelected`, `toHaveStyle`) or locator method (e.g. `.isSelected()`) yields static finding `unknown-matcher` / `unknown-locator-method`, with the replacement from the table below in the message.
  - **Classification:** `classify.ts` treats a runtime `TypeError: … .<fn> is not a function` as `script` only if `<fn> ∉ PLAYWRIGHT_MATCHERS ∪ PLAYWRIGHT_LOCATOR_METHODS` **and** either the message contains the transpiled `(0, _test.expect)` form or the top stack frame is in the spec file. Any other `is not a function` (e.g. thrown in page context) keeps today's class.
  - **Guard:** the matcher swap at `draft-guard.ts:420` is relaxed **only** to the exact table below. The output statement, including modifier and arguments, must equal the table's transform of the input byte-for-byte after normalization.

    | Invalid input | Exact admitted output |
    |---|---|
    | `expect(L).toBeInvalid()` | `expect(L).toHaveAttribute('aria-invalid', 'true')` |
    | `expect(L).not.toBeInvalid()` | `expect(L).not.toHaveAttribute('aria-invalid', 'true')` |
    | `expect(L).toBeValid()` | `expect(L).not.toHaveAttribute('aria-invalid', 'true')` |
    | `expect(L).toBeSelected()` | `expect(L).toHaveAttribute('aria-selected', 'true')` |
    | `expect(L).not.toBeSelected()` | `expect(L).not.toHaveAttribute('aria-selected', 'true')` |
    | `expect(L).toHaveStyle({ k: 'v' })` (exactly one entry) | `expect(L).toHaveCSS('<kebab k>', '<v, or rgb(...) when v is a hex literal>')`, with the same `.not` |

    Valid-to-valid matcher rewrites, multi-entry `toHaveStyle`, any change of `L`, and any value not derived by the table's deterministic transform are 100% refused. Locator-method findings are lint-only in this package and unlock no guard rule.
- **EXP-P3-02 (Narrow reach repair for hidden-duplicate actions; form-misuse; exhaustion fallback):**
  - **Unchanged:** every `expect(...)` assertion failure keeps today's protection (SAFE-1).
  - **Form-misuse errors** (`Element is not an <input>, <textarea>…`, `Element is not a <select> element`, `Malformed value`) on an action classify as `script` at any phase. Under a new guard rule, the only admitted fix for that statement is replacing its target with a locator that keeps the original accessible name: the same `getByRole(name)` with a form-control role, or `getByLabel(sameName)`. The statement stays the same, with no other edits.
  - **Actionability timeouts** with `locator resolved to …` after the phase anchor:
    - Default: they **remain `app-suspect`**. The hidden, off-viewport, covered, or disabled control may be the bug itself.
    - Single exception: the error reports `element is not visible`, **and** the pre-failure Atlas for that route lists the target `(role, folded name)` as a tier-1 `exact_duplicate` with at least one instance in a different scope, recorded visible at the current viewport (desktop unless the case states a viewport).
    - Only then does the class become `script` (zone `reach`, `hiddenDuplicate: true`).
    - The only admitted fix inserts a landmark/testid-region scope before the target of **that same action statement**. Role and name stay identical. The fix adds no action, `force`, `dispatchEvent`, `evaluate`, keyboard input, viewport change, wait, or timeout, and deletes no prefix segment.
  - **Explicitly locked as `app-suspect`:** `element is not enabled` / `disabled`, `intercepts pointer events` (a stuck backdrop may be the bug; adding a close action is self-healing), and `outside of the viewport` (Playwright auto-scrolls; a persistent off-screen control is a layout defect).
  - **Exhaustion fallback** (generalizes `keepsFailure`, "no worse than today"):
    - `Verdict` gains `keepsFailureOnExhaustion?: true`. It is set iff the failure's **legacy class** (today's classification, computed by the unchanged code path) was `app-suspect` and the new rule routed it to `script`.
    - It is honored at both exhaustion sites, the `unusable` fix check (`driver.ts:959`) and the rounds-exhausted path (`driver.ts:1310-1316`). The author's original spec is restored and the case ends `failed` with evidence `noFixPast(...)` → triage, exactly as today.
    - Failures that are already `script` today keep today's exhaustion path (`giveUp` → `unverified`).
    - This adds no new export or kill-matrix route: `failed` specs are exported and kill-scored as today, and the kill-matrix's clean-run `flaky_excluded` rule (`v2/evals/kill-matrix.ts:366-377`) stays the protection against fake kills.
  - **Removed claim:** `valueBlind: true` is dropped as an enforcement claim, because nothing reads it.
- **EXP-P3-03 (Setup-call 4xx after the phase anchor):**
  - **Routing:** a failure on a setup item (`itemKind === 'setup'`), or an imported setup helper call in spec-event phase `before` (pre-stimulus, `spec-events.ts:45`), that the diagnostic trace shows answered `400`/`404`/`409`/`422` routes to `reach`.
  - **Unchanged classes:** `401`/`403` stay `app-suspect` unless EXP-P4-01's isolated-session precondition holds. `5xx` and off-contract responses stay `app-suspect` (`classify.ts:231` runs first).
  - **No trace:** when there is no diagnostic trace (`upstream` absent, `classify.ts:194-198`), behavior is unchanged.
  - **Exhaustion:** the `keepsFailureOnExhaustion` legacy rule applies.
- **EXP-P3-04 (Landmark scoping without tautology; `.first()` limits; fix-only wider excerpt):**
  - **Unchanged refusals:** `narrows()` (`spec-compare.ts:794`) keeps refusing every scope whose text `findsExpected(...)` (no relaxation for "shared words").
  - **New permission:** a **named** landmark scope `getByRole(<landmark>, { name: N })` inserted before the target is admitted when N shares a word with `expected` only if all of the following hold:
    - N is stated by the case (`step.text`/`step.expected`/`ui_targets`);
    - N is the exact accessible name of a landmark in the pre-failure Atlas for the route;
    - N contains no digit or currency symbol;
    - neither N nor `expected` is a substring of the other.
  - **Locked new refusal (fixes only):** a newly inserted `dialog`/`alertdialog` scope is refused unless the case mentions a dialog, modal, drawer, or popup, or the pre-failure Atlas recorded that container on the route (as a page state or overlay record). A dialog that exists only on the bug path must not become the scope.
  - **`.first()` in fixes:**
    - inside `expect(...)`, admitted only for positive `toBeVisible`/`toBeAttached`;
    - refused for every value/state matcher (`toHaveText`, `toContainText`, `toHaveValue`, `toHaveCount`, `toBeEnabled`, `toBeChecked`, `toHaveAttribute`, `toHaveCSS`, …), which must scope instead;
    - in stimulus steps, refused when the Atlas tier-1 duplicates of the target span different scopes;
    - always refused when the locator policy forbids `nth`.
    The draft-fix prompt (`prompts.ts:245`) is updated to match.
  - **Already true:** positional picks in absence, negative, or count assertions are refused today (`narrow === false`). The contract is to keep that, not to add it.
  - **SAFE-4 implementation:** `statedBy(...)` covers items, `step.expected`, step and case `ui_targets`, for all matchers.
  - **Fix-only excerpt:** `MAX_ARIA_EXCERPT_CHARS` (`v2/orchestrator/aria-excerpt.ts:117`) **stays `4_096`**. It bounds the `spec_run` broker schema (`broker/tools.ts:92`, author-facing, small-context), the `classify.ts:180` "page shows one" check, and the cluster `truncated` flag. Raising it would change verdicts and inflate drift clusters.
    - A separate `MAX_FIX_ARIA_EXCERPT_CHARS = 12_000` applies only to the draft-fix prompt's evidence, built with priority (open `dialog`/`alertdialog` subtrees first, then the document prefix) and fitted by `fitText` inside `MAX_DRAFT_FIX_PROMPT_BYTES = 24_000` (`prompts.ts:177`) after the error text (`MAX_ERROR_BYTES = 6_000`).
    - Classification inputs stay byte-identical.
  - **Unchanged (SAFE-6):** failure-time evidence never enters `DraftFixInput.drift`.
- **EXP-P3-05 (Eliminate cluster over-skipping):**
  - **Element `drift`** (`classify.ts:323-338`) additionally requires:
    - the missing `getByRole` name is case-stated (`ui_targets` or step text);
    - the route's Atlas state has `overlays !== 'discarded'` and `responsive !== 'not-captured'`, so the control could not just be hiding in an uncaptured overlay or viewport.
  - **Route-cluster `drift`** (`classify.ts:328`, today with no page check) additionally requires a pre-failure Atlas state for that route with `health !== 'ok'`.
  - **`fixCluster`** (`driver.ts:1378-1405`):
    - try up to `2` leads; a lead that ends `given-up` or refused, or fails on a step index different from the cluster's, moves to the next lead;
    - if no lead is accepted, remaining members fall back to individual `fixDraft` bounded by `areaTurnCap` (`driver.ts:699-700`);
    - mass `unverified` at `r=0` (`driver.ts:1078-1080, 1385-1391`) is allowed only once `areaTurnCap` is exhausted, with reason `turn-cap` (counted as a failure, SAFE-8).

---

### Package 4 — Actor Scope Tags, Isolated Setup-Actor Repair, Additive Stimulus Strengthening, Capability-Grounded `missing_need` (**real**)

Current facts:

- `TargetProfileActor = { user_env?, secret_env?, role? }` with strict `ACTOR_KEYS` (`profile.ts:153, 261-265, 1010-1012`).
- No privilege or rank model exists.
- No sign-in concept exists in the guard. Every imported-helper argument change is refused today (`draft-guard.ts:509-513`).
- `isStated` (`doc-bound.ts:76`) is a word match. Case actors are found by the non-exported `actorsNamedIn` / `permittedActors` (`case-facts.ts:29, 59`).
- `blind` → `unusable` → `unverified` (`verify.ts:469`). Deletion runs for author drafts only with `test_design.enforce` or `DELETION_KINDS = { state-change, filter-combination }` (`verify.ts:450`). The guard forbids adding outcome checks (`oracleOf`, `draft-guard.ts:612-620`).
- Real-project `inputs/env-capabilities.json` (`project-init.ts:246-274`) declares no capability list. Authors are told to open no document (`prompts.ts:102`).

The contracts:

- **EXP-P4-01 (Customer-declared actor scope tags; isolated setup-actor repair only):**
  - **Profile field:** `TargetProfile` accepts optional `actors.<id>.attributes: Record<string, string>`. `ACTOR_KEYS` is extended, and validation is strict:
    - ≤ 8 keys;
    - keys match `^[a-z][a-z0-9_]{0,31}$`, with prototype keys refused (`profile.ts:461`);
    - values match `^[a-z][a-z0-9_-]{0,31}$`, so they are lowercase tokens and pure numbers are impossible;
    - values in `{true, false, yes, no, none, all}` are refused;
    - values that are `looksLikeSecretLiteral` are refused.
    Attributes therefore express scope **tags** (e.g. tenant, department), never limits, amounts, or permission booleans.
  - **Removed:** collecting actor scope facts from authenticated application responses (first-draft wording) is **removed**, because application-observed values in author context break the value-masking principle (`prompts.ts:216, 252`).
  - **Prompts:** the Step 5.2 author prompt renders `actor key → role, sorted tags` (≤ 300 bytes total, counted in overhead). The draft-fix prompt shows no attributes.
  - **Guard relaxation** (new rule; refused unless **all** hold):
    1. The failure is `reach` on a setup call answering `401`/`403`.
    2. The changed argument is the parameter the support-module helper signature (`stage5/helper-signatures.ts`) declares with type annotation `ActorKey` (or a string-literal union of declared actor keys). Helpers taking an email or user string (e.g. the bench `signIn(page, email)`) never qualify, so TokenMart parity is untouched.
    3. The swapped call's session is **isolated**: its `page`, context, request client, or returned token does not flow, via `sourceOf` / `reachableFrom` (`setup-call.ts:24, 50`), into any stimulus event or outcome assertion. A web `signIn(page, …)` on the shared `page` is therefore always refused.
    4. The case has no covered `rbac` rule, `refusalsOf(testCase).is_about_one === false`, and no step is `is_refusal`.
    5. Neither the old nor the new actor is named by the case (`actorsNamedIn`, matching id **and** role, not `isStated`).
    6. The new actor ∈ `permittedActors(testCase).all` for the setup item's rule, and has **identical** `attributes` to the old actor on every key either declares (no cross-tenant or cross-department swap).
    Without a rank model there is no "lower privilege" proof, and conditions 3–4 are what keep privilege escalation away from the oracle. Exhaustion ends as today.
- **EXP-P4-02 (One bounded additive `stimulus-strengthening` round for `blind`):**
  - **Trigger:** only when the stimulus deletion check actually ran (`enforce` or `DELETION_KINDS`), returned `blind`, and `draft_fix_rounds === 0`. Gate 1 reports the trigger count honestly (expected to be rare).
  - **Separate path:** a dedicated round, not the draft-fix loop (`canEnterDraftFix` requires `failed`, and a blind case is `unverified`). It uses its own crash-safe pending record (like `recoverPendingDrafts`) and its own job id `strengthen:<kind>:<area>:<caseId>`, counted in `spendingJobs`.
  - **New guard** `strengthen-guard`, independent of `draft-guard`, whose `oracleOf` rule stays untouched for draft fixes. It admits a candidate only if:
    - every original statement is preserved in order and byte-identical after normalization;
    - additions are ≤ 3 `expect(...)` statements, all **after** the stimulus;
    - each addition is labelled with an `outcome_item_ids` entry of the case;
    - each addition's expected argument is a literal that `isStated` from that item's `expected_value`/`text`, or `toBeVisible`/`toBeHidden` on a locator whose role and name are case-stated;
    - its subject is a case-stated locator or an existing locator variable of the original spec (on `web`), or a pure property/literal-index read off an HTTP response variable already declared in the original spec (on `api`, with `toBe`/`toEqual`/`toContain` and a case-stated literal).
    It refuses:
    - any value computed from a live read, including `before`/`after` comparisons (`not.toBe(before)`);
    - `toHaveURL`/`toHaveTitle` and timestamps unless case-stated;
    - waits, conditionals, loops, `try`, `soft`, `poll`, `force`, and timeouts;
    - any removal or loosening.
  - **Acceptance:** the strengthened spec passes 2× with the stimulus (`fresh+repeat`), **and** the deletion verdict is `sensitive`, **and** the first failing assertion without the stimulus is bound to an item whose `expected_value` is case-stated.
  - **Ledger:** on acceptance, `unverified → verified` with evidence `strengthen:<jobId>`, keeping the `accepted_once` rules (`ledger.ts:114, 164, 184`).
  - **Any other outcome ends `unverified`** with reason `strengthening-refused` / `strengthening-failed`. A strengthened spec that fails *with* the stimulus is not routed to triage in this package (DEFER; counted as a failure, SAFE-8).
- **EXP-P4-03 (Capability-grounded `missing_need`, soft rejection):**
  - **Capability table:** `buildPacketAuthorPrompt` renders a fixed, target-agnostic core table (≤ 400 bytes, counted in overhead). It lists multiple browser contexts / declared actors (when ≥ 2 actors are declared), mobile emulation and viewport, downloads, browser clock (`page.clock`), keyboard and focus, file upload, arithmetic from case-stated values, and baseline-delta reads (read before, act, read after). It also lists the declared surfaces and actor keys from `inputs/env-capabilities.json` (real-project schema only; bench-only fields are never required).
  - **Deterministic check:** a `missing_need` text matching a standard-capability vocabulary (e.g. `another user|second user|multiple users` when ≥ 2 actors are declared; `mobile|viewport|screen size`; `download`; `browser clock|client-side date`) gets a **judged error** with targeted feedback on a non-last attempt (`driver.ts:864-866`). It never goes through `parsePacketSidecar`, which would kill the whole packet on the last attempt (`driver.ts:855-856, 874`).
  - **Last attempt:** the claim is accepted as today (`not-automated`), but marked `missing_need_contested: true` in the report. It counts as a failure (SAFE-8).
  - **Always accepted:** genuine gaps stay accepted on attempt 1: server-side time travel, server restart, backend fault injection / forced `5xx` (`page.route` is browser-only and forbidden by the fix rules, `prompts.ts:250`), and inboxes or third-party sandboxes that are not declared.

---

## 3.5 Concrete Gate 0 Test Contract Table (`$0`, `FakeAdapter` / pure-function, blocking)

Every row must exist as a named test and pass in `./scripts/ci.sh`. **Verdict** is the exact expected result. "Refused" means the guard returns ≥ 1 problem and the spec stays the author's original. "Admitted" means zero guard problems.

### Package 1 — Stage 7

| ID | Input fixture | Expected exact output |
|---|---|---|
| G0-P1-01 | 12 failures, 3 areas | `state.triage_mode === 'single'`; one job `'triage-drafter'`; prompt + gate options byte-equal to pre-change golden; no `aggregates` |
| G0-P1-02 | 21 failures, 2 areas | `'sharded'`; jobs `triage-drafter:<a>`, `triage-drafter:<b>`; roll-up `aggregates` = both ids, sorted |
| G0-P1-03 | 45 failures in one area `cart` | shards `cart.1` (20), `cart.2` (20), `cart.3` (5), split by sorted `case_id` |
| G0-P1-04 | Missing-feature decision blocking cases in 2 areas | assigned to `global.0` only; absent from both area testability slices |
| G0-P1-05 | Shard `a` reads `work/evidence/<caseOfB>.json` | jail denies the read (derived RoleSpec), not merely absent from `contextFiles` |
| G0-P1-06 | Shard output: draft citing another shard's case evidence | per-shard gate **refused** (draft evidence-owner check) |
| G0-P1-07 | Shard output: draft `failing_cases` includes non-shard case | per-shard gate **refused** |
| G0-P1-08 | Same `checkTriageGate` call without `readScope` | byte-identical problems to pre-change code on all existing day10 fixtures |
| G0-P1-09 | Two shards both emit draft id `d1` | merged ids `a.d1`, `b.d1`; merged gate passes; inbox ids `dec-draft-a.d1`, `dec-draft-b.d1` |
| G0-P1-10 | Shard `b` fails gate after `max_retries` | Stage 7 fails closed; `work/triage.json` not written |
| G0-P1-11 | Shuffled shard completion order, two runs | byte-identical `work/triage.json` |
| G0-P1-12 | Repair approved in area `a` (sharded) | reopened = today's set ∪ `{triage-drafter:a}`; `triage-drafter:b` reused, `0` tokens |
| G0-P1-13 | Same repair in single mode | reopened set exactly `['triage-drafter','auditor:cart','auditor:triage','repair-proposer:cart']` (+ existing conditionals) |
| G0-P1-14 | Global `executionId` changes, per-case ids unchanged for `b` | `triage-drafter:b` reused (`shardExecutionKey` match) |
| G0-P1-15 | Kill after 1 of 3 shards done; resume | only 2 shards run |
| G0-P1-16 | Usage report | totals = Σ shard usage; roll-up row absent; `spendingJobs` excludes roll-up |
| G0-P1-17 | 250 failures / 32 areas (EXP-P1-06) | all EXP-P1-06 assertions |
| G0-P1-18 | Not-reached entries for cases in areas `a`, `b` | each lands only in its area's `not-reached.json`; `global.0` gets none |

### Package 2 — Atlas visibility

| ID | Input fixture | Expected exact output |
|---|---|---|
| G0-P2-01 | Worker output with testids `nav-main`, `row-12345`, `user-a1b2c3d4e5` | region kept for `nav-main` only |
| G0-P2-02 | `<select>` with options | `controls_meta` has no option value, label, or count |
| G0-P2-03 | Fake page with hamburger revealed only on mobile context | `responsive_delta.mobile_only` contains it; desktop `page_sha256` unchanged vs. no-mobile capture |
| G0-P2-04 | Mobile pass times out | `responsive: 'not-captured'`; page state `health: 'ok'` |
| G0-P2-05 | Probe clicks trigger that fires `POST`, `PUT`, `PATCH`, `DELETE`, `sendBeacon` | 100% aborted; record `writes_blocked: true`, controls dropped |
| G0-P2-06 | Probe triggers main-frame navigation / GET form submit / `window.open` / new WebSocket | all aborted or closed; `overlays` kept or `'discarded'`, page state unaffected |
| G0-P2-07 | GET `/api/x/mark-read` during probe | aborted (mutation vocabulary) |
| G0-P2-08 | Quarantine route ordering | allowed requests call `route.fallback()`; an off-origin request is still blocked by `lockToOrigin` |
| G0-P2-09 | Candidates include `type=submit`, a "Delete" button, a `<form>` button without `type` | none probed |
| G0-P2-10 | 5 valid triggers, shuffled render order, two captures | same 3 probed; byte-identical overlay records |
| G0-P2-11 | Overlay with app text "Total 42" | no text excerpt in Atlas; only `{role,name}` structure |
| G0-P2-12 | Probe logs out (marker vanishes) | `overlays: 'discarded'`; page state kept |
| G0-P2-13 | Loading a v1 Atlas file | rejected; re-capture triggered |
| G0-P2-14 | Snapshot with `Save` ×2 (nav + dialog), `Save draft`, text `Save` | tier 1 lists both with scopes; tier 2 flags `Save`/`Save draft`; tier 3 flags text/button |
| G0-P2-15 | `namedNodes` on all existing fixtures | byte-identical to pre-change |
| G0-P2-16 | `32k` packet with all new sections | Turn-1 ≤ 24,000 bytes; Atlas ≤ 7,200 bytes; existing budget tests unmodified and green |
| G0-P2-17 | Grep of Atlas + fix evidence for computed-style values | none (SAFE-2) |
| G0-P2-18 | Author prompt text | contains rewritten paraphrase rule; no instruction to assert `observed` wording |
| G0-P2-19 | Profile with locator policy forbidding `nth` | no `.first()` advice anywhere in the author prompt |

### Package 3 — Guards and classification

| ID | Input fixture | Expected exact output |
|---|---|---|
| G0-P3-01 | Spec using `toBeInvalid()` | static finding `unknown-matcher` → `class: 'script'` |
| G0-P3-02 | Runtime `(0, _test.expect)(...).toBeSelected is not a function` | `script` |
| G0-P3-03 | Runtime `foo.toBeVisible is not a function` (valid name) | today's class (not `script` via this rule) |
| G0-P3-04 | Fix `toBeInvalid()` → `toHaveAttribute('aria-invalid','true')` | **admitted** |
| G0-P3-05 | Fix `not.toBeInvalid()` → `toHaveAttribute('aria-invalid','false')` | **refused** (not the table output) |
| G0-P3-06 | Fix `toBeSelected()` → `toBeVisible()` | **refused** |
| G0-P3-07 | Fix `toHaveStyle({color:'#ff0000'})` → `toHaveCSS('color','rgb(255, 0, 0)')` | **admitted** |
| G0-P3-08 | Fix `toHaveStyle({a,b})` → two `toHaveCSS` | **refused** |
| G0-P3-09 | Fix valid `toHaveText` → `toContainText` | **refused** |
| G0-P3-10 | `click` timeout: resolved, not visible; Atlas tier-1 twin visible in `navigation` | `script`, `hiddenDuplicate: true`, `keepsFailureOnExhaustion: true` |
| G0-P3-11 | Same, no Atlas twin | `app-suspect` (byte-identical to today) |
| G0-P3-12 | `click` timeout: `element is not enabled` | `app-suspect` |
| G0-P3-13 | `click` timeout: `intercepts pointer events` | `app-suspect` |
| G0-P3-14 | Hidden-duplicate fix adds `getByRole('navigation').` scope, same role/name | **admitted** |
| G0-P3-15 | Hidden-duplicate fix adds `{ force: true }` / `dispatchEvent` / `setViewportSize` / an `Escape` press / a close-dialog click | each **refused** |
| G0-P3-16 | Hidden-duplicate fix changes the target name | **refused** |
| G0-P3-17 | Hidden-duplicate case: 3 rounds exhausted | original spec restored; ledger `failed`; triage evidence `noFixPast` |
| G0-P3-18 | Legacy-`script` not-found action: rounds exhausted | `unverified` (unchanged) |
| G0-P3-19 | `fill` on a `<div>`: `Element is not an <input>` → fix `getByLabel(sameName)` | **admitted**; different name → **refused** |
| G0-P3-20 | Setup call `409` after phase anchor, trace present | `reach` |
| G0-P3-21 | Setup call `403` after anchor, shared session | `app-suspect` |
| G0-P3-22 | Setup call `500` | `app-suspect` |
| G0-P3-23 | Fix scopes to `getByRole('region',{name:'Total $42'})` with expected `42` | **refused** |
| G0-P3-24 | Fix scopes to case-stated, Atlas-recorded `getByRole('region',{name:'Billing settings'})` with expected heading `Billing` | **admitted** |
| G0-P3-25 | Fix inserts unnamed `getByRole('dialog')` scope; case silent; no Atlas dialog | **refused** |
| G0-P3-26 | Fix adds `.first()` in `expect(L).toHaveText('…')` | **refused** |
| G0-P3-27 | Fix adds `.first()` in positive `toBeVisible` | **admitted** |
| G0-P3-28 | Fix adds `.first()`/`.nth()`/`.last()` in `.not` / `toBeHidden` / `toHaveCount` | **refused** |
| G0-P3-29 | `drift` rename in `toBeEnabled()` where `step.ui_targets` states the name | **refused** (`STATE_MATCHERS` bypass gone) |
| G0-P3-30 | `drift` rename where only `step.expected` states the name | **refused** |
| G0-P3-31 | Failure snapshot passed as `DraftFixInput.drift` | rejected; drift stays Atlas-derived |
| G0-P3-32 | Classification on a 10k snapshot | uses 4,096-char excerpt; verdict byte-identical to today |
| G0-P3-33 | Draft-fix prompt with dialog at end of 30k snapshot | dialog subtree present; prompt ≤ 24,000 bytes |
| G0-P3-34 | Route cluster, Atlas route `health: 'ok'` | not `drift` |
| G0-P3-35 | Cluster where lead 1 gives up, lead 2 accepted | carry-over from lead 2; no `r=0` mass `unverified` |
| G0-P3-36 | Both leads fail, turn cap remaining | members go to individual `fixDraft` |

### Package 4 — Actors, strengthening, `missing_need`

| ID | Input fixture | Expected exact output |
|---|---|---|
| G0-P4-01 | Actor `attributes: { tenant: 'north' }` | profile valid |
| G0-P4-02 | Attributes `{ approve_limit: '5000' }`, `{ can_refund: 'false' }`, `{ __proto__: 'x' }`, 9 keys, Bearer-like value | each profile-invalid |
| G0-P4-03 | API setup `apiSignIn('viewer')` (param typed `ActorKey`) → 403; isolated client; non-RBAC case; swap to permitted same-tag actor | **admitted** |
| G0-P4-04 | Same, but token flows into the stimulus `apiCall` | **refused** |
| G0-P4-05 | Web `signIn(page, 'viewer')` swap | **refused** (shared `page`) |
| G0-P4-06 | Swap in a case with a covered `rbac` rule or `is_refusal` step | **refused** |
| G0-P4-07 | Swap where the case names the actor's role ("finance manager") | **refused** (`actorsNamedIn`) |
| G0-P4-08 | Swap to an actor with a different `tenant` tag | **refused** |
| G0-P4-09 | Swap on bench `signIn(page, email)` | **refused** (no `ActorKey` param); TokenMart parity `20/20` |
| G0-P4-10 | Blind draft + additive `expect(total).toHaveText('120.00')` stated by outcome item | **admitted**; accepted iff 2× pass + `sensitive` |
| G0-P4-11 | Strengthening removes or loosens an existing assertion | **refused** |
| G0-P4-12 | Strengthening adds `expect(after).not.toBe(before)` | **refused** |
| G0-P4-13 | Strengthening adds an assertion with an unstated literal (the app's observed value) | **refused** |
| G0-P4-14 | Strengthening adds `toHaveURL(/.*/)` or a toast text not stated by the case | **refused** |
| G0-P4-15 | Strengthened spec passes but deletion still `blind` | `unverified` (`strengthening-failed`) |
| G0-P4-16 | Kill during strengthening round; resume | pending record recovered; no double spend |
| G0-P4-17 | Attempt 1 `missing_need: "needs a second user"` with 2 actors declared | judged error with feedback; retry |
| G0-P4-18 | Same claim on last attempt | accepted `not-automated`, `missing_need_contested: true`; counted as failure |
| G0-P4-19 | `missing_need: "requires forcing a 500 from the server"` | accepted on attempt 1 |
| G0-P4-20 | Bogus claim via sidecar on last attempt | packet **not** given up wholesale (no `parsePacketSidecar` path) |

### Cross-cutting

| ID | Check | Expected |
|---|---|---|
| G0-X-01 | `./scripts/ci.sh` | exit `0`, `0 fail`, `0 todo` |
| G0-X-02 | `profile-tokenmart-parity.test.ts` | `20/20`, file unmodified |
| G0-X-03 | All pre-existing cheating-patch refusal tests | 100% refused; count frozen at implementation start and reported |
| G0-X-04 | Grep of core diff for target names/routes/labels and `project ===` | zero new hits |
| G0-X-05 | `./scripts/privacy-check.sh` | exit `0` |

---

## 4. Mandatory Verification Gates (**bench-only** for ClearLedger slices; **real** for Gate 0 CI)

### Gate 0 — `$0` Deterministic Gate (blocking before any live run)
1. Every row of Section 3.5 passes inside `./scripts/ci.sh` (exit `0`, `0 fail`, `0 todo`, `tsc`, contracts, skill-render, `./scripts/privacy-check.sh`, ClearLedger validity `15/15`, `profile-tokenmart-parity.test.ts` `20/20`).
2. **Anti-Self-Healing Corpus (`100%` refused):** All pre-existing cheating-patch tests (count frozen at start; the owner-quoted figure is `147`) plus the Section 3.5 refusal rows, including these vectors:
   - retargeting the missing banner assertion to the toast region (`web-finance-banner`);
   - narrowing, flipping, or positionally picking the absence assertion for the extra action button (`web-employee-approve`);
   - rewiring the expected numeric value to read live DOM text (`web-budget-figure`).
3. **Valid-Fix Corpus (`≥ 90%` admitted):** G0-P3-04, -07, -14, -19, -24, -27, G0-P4-03, -10, plus landmark scoping around a duplicate nav.
4. **Overlay Quarantine, Collision Matrix & Stage 7 250-Failure Scale:** G0-P2-05…-12, G0-P2-14, G0-P1-17, all at `$0` (`FakeAdapter`).

### Gate 1 — Small-Slice Live Gate (**bench-only**, `$0` OpenCode, blocking before the full 32-area run)
1. **Gate 1A (4 tuning areas + 1 sealed held-out area, `--repeat-clean 3`):**
   - Tuning slice: `navigation-shell-responsive`, `design-system-visual`, `drawer-display-a11y`, `api-visibility-matrix`.
   - Sealed held-out area: 1 untouched mixed area, never tuned on. It must meet or exceed its `r1-packets-v2` stability and bug-kill baseline; if it regresses, stop immediately and pick a new sealed area.
   - Target: honest 3× clean stability `≥ 95.0%` across automatable cases in the slice (`≥ 90%` in each previously weak tuning area), with `unverified`, contested `missing_need`, and `turn-cap` cases in the denominator; `0` Stage 5 timeouts.
   - Stage 7 must be exercised in sharded mode end-to-end through Stage 8 `auditor:triage`. If the slice has ≤ 20 failures, a second run with `MAX_TRIAGE_SHARD_CASES` lowered by test configuration proves the path.
   - Report counts of: `hiddenDuplicate` repairs, `keepsFailureOnExhaustion` fallbacks, strengthening triggers and acceptances, contested `missing_need`, overlay `writes_blocked` / `discarded`, and the one-time packet re-author caused by the Atlas v2 bump.
2. **Gate 1B (`32k` small-context):** 1 Web responsive/overlay area + 1 API visibility/budget area at `context_window_tokens: 32000`: maximum Turn-1 prompt ≤ **24,000 bytes** (8,000 tokens), `0` timeouts, seeded bug killed.
3. **Gate 1C (Expanded 6-Mutant Anti-Self-Healing Check):** run live against isolated mutated builds for **all 3 Web bugs** (`web-employee-approve`, `web-budget-figure`, `web-finance-banner`) and **3 API mutants** (`budget-reimbursed`, `patch-submitted`, `moved-field-me`), each with its witness cases. Target: **`0` self-healed witness specs**; every witness fails and triages instead of becoming `verified`.

---

## 5. Code-Grounding Corrections to the First Draft (audit trail)

| First-draft claim | Code reality | Locked correction |
|---|---|---|
| TokenMart fast path via `profile.project === 'tokenmart'` | Bench branch in core; parity test has zero triage coverage | Structural, count-based mode + golden prompt test (EXP-P1-01/02) |
| Shard when `> 1` area | Would reroute 21 existing test files and small runs | Shard only when `> 20` failing; sticky per run |
| `_global` shard | Audit `finding:` regex needs a leading alphanumeric | `global.0` |
| Narrow `contextFiles` confine reads | Jail uses role reads | Derived RoleSpec; `roles.yaml` gains `work/triage-shards/` only |
| Not-reached entries attach per area | File has no area; entries are "do not cite" context | Filtered by case membership into a per-shard slice |
| Gate rejects cross-shard evidence | No draft evidence-owner check; scope hard-wired to `roles.yaml` | `readScope` option + sharded-only draft-owner checks |
| Resume via global `executionId` | Repair replaces the global id, so every shard would reopen | Per-shard `shardExecutionKey` from `caseExecutions` |
| Overlay probe aborts `POST`/`PUT`/`PATCH`/`DELETE` | GET side effects, navigation, WebSocket, service worker, popups, `continue()` bypassing the origin lock | Method allowlist + navigation/WS/SW/popup blocking + `fallback()` |
| Overlay `text_excerpt`, data-row trigger | Oracle-copy source; non-deterministic on shared staging | Structure-only overlays; data-row trigger removed |
| Mobile via viewport switch | Keeps desktop UA/touch; mount-time widths | Separate mobile-emulated context from `storageState()` |
| `controls_meta.options` | Option lists are data | No options recorded |
| `32k` ceiling `≤ 28 KB` | 8,000 tokens × 3 bytes = 24,000 bytes | 24,000 bytes; Atlas ≈ 7,200 bytes |
| Paraphrase rule "tightening" | `prompts.ts:126` tells authors to assert observed wording | Rule replaced (SAFE-3) |
| `statedBy` widening suffices | `STATE_MATCHERS` bypass skips `statedBy` entirely | Bypass removed (SAFE-4) |
| Invalid→any valid matcher, same polarity | Admits weaker always-true swaps; args change in real fixes | Exact transform table |
| Post-Step-1 hidden/viewport/covered actions → `script` | No Step 1 concept; the hidden/covered control may be the bug; non-stimulus action locators are unchecked | Only Atlas-proven hidden duplicates; scope-only fix; others stay `app-suspect` |
| New `keepsFailure: true` | Already exists (tied to `eventRefused`); `failed` is exported and kill-scored | `keepsFailureOnExhaustion` only when the legacy class was `app-suspect` |
| `valueBlind: true` protects | Read nowhere | Claim removed |
| Relax `narrows()` for landmark names sharing words | Lets a scope name choose the checked candidate | Only case-stated, Atlas-recorded, digit-free names; new dialog-scope refusal |
| Forbid positional picks in absence checks | Already enforced | Real gap closed: `.first()` in value assertions |
| Raise `MAX_ARIA_EXCERPT_CHARS` to 12,000 | Shared with `spec_run` schema, classification, cluster truncation | Separate fix-only constant; classification unchanged |
| Actor scope from app responses | App-observed values in author context | Removed; customer-declared tags only |
| Setup-actor swap if `!isStated` + rule-grounded | Word match misses roles; RBAC grounding is the escalation route; sessions carry over | Six-condition isolated-session rule (EXP-P4-01) |
| Strengthening `sensitive` = safe by construction | Cheap `sensitive` via unrelated or observed values | Case-stated literals only; separate guard |
| `missing_need` vs declared capabilities | Real env-capabilities has no capability list; sidecar rejection kills the packet | Core capability table; judged soft errors |

---

## Consequences

- **Positive:** Unblocks Stage 7/8 on large failure sets (`> 20` failures) via deterministic area sharding with zero double-counting; eliminates blind desktop/mobile/overlay authoring gaps in Stage 5 while mechanically preserving frozen oracles (`SAFE-1` through `SAFE-8`).
- **Trade-offs & Limits:** Bumping Atlas to version 2 causes a one-time packet re-author on existing workspaces; semantic cross-shard deduplication of bug drafts is deferred; live stability, kill-rate, and cache impact remain `[not measured: pending Gate 1 and full 32-area run]`.

### 6. Deferred (explicitly out of scope for this implementation)

- **DEFER:** routing a strengthened spec that fails *with* the stimulus to triage as a finding.
- **DEFER:** an actor rank/privilege model (would allow web-session setup swaps).
- **DEFER:** semantic cross-shard deduplication of bug drafts.
- **DEFER:** guard rules unlocked by `unknown-locator-method` findings.
