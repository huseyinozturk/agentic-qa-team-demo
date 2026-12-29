# Stage 5 Round 2: SPA Hidden-DOM Visibility, Chained Setup Repair, Plain-Button Overlay Discovery, Effective CSS Authoring, and Pre-Login Auth Trace Isolation

- **Status:** Locked Expected Specification (pre-implementation contract, code-grounded against commit `3326ae6`)
- **Date:** 2026-12-29
- **Scope:** Core orchestrator and broker (**real** customer-product capability) + **bench-only** Gate 1 verification criteria
- **Depends on:** `docs/adr/stage5-packet-decomposition.md`, `docs/adr/stage5-95pct-visibility-and-stage7-sharding.md`, `docs/real-world-adoption.md`
- **Implementer contract:** the implementer builds strictly against Sections 2 and 3.5. Every relaxation below is an *additional, narrower* path; no existing refusal, matcher table, quarantine rule or budget test is loosened. Auditors judge the diff against the MUST rules and the named `G0-R2-*` tests only.

---

## Context

Gate 1A (`184` cases across 5 areas, including 4 hardest areas and 1 untouched sealed area `expense-rejection`) proved:
- Stage 7 area sharding -> Stage 8 `auditor:triage` passed end-to-end (`8/8` shards on attempt 1, `0` timeouts, `0` gate errors).
- Zero regressions on the sealed held-out area (`30/32` vs `28/32`), strict-mode failures dropped sharply (`~25 -> 3`), Gate 1C passed `6/6` (`0/7` self-healing across 3 Web + 3 API mutants), and Gate 1B (`32k`) passed `44/44` (`0` timeouts, `0` prompt overflows).
- However, `65` of `184` cases in the 4 hardest tuning areas remained non-verified, and `~56` of those `65` failures came from 5 concrete, general-market gaps observed across arbitrary web/API customer apps:
  1. **SPA mounted-but-hidden views (`~15` cases):** Modern SPAs hide inactive views via `hidden` / `display: none` while keeping them in the DOM; authors wrote `toHaveCount(0)` / `count() === 0`, which fails on mounted-hidden elements.
  2. **Chained setup refusal + setup enum casing + undocumented setup key typos (`~15` cases):** A pre-stimulus `POST` succeeds (`201`) and a follow-up pre-stimulus setup call that uses its answer is refused (`400`/`422`) citing a field that only the first endpoint documents; or setup sends `'Meals'` vs documented `'meals'`; or setup sends an undocumented typo key (`date`) vs documented key (`expenseDate`) and the guard blocks fixing it because `"date"` appears in prose.
  3. **Plain-button modals/drawers (`~8–11` cases, `overlays: []`):** `overlayTriggers` only clicks controls carrying `aria-haspopup`, `aria-expanded="false"`, or `aria-controls` pointing to a `<dialog>`, missing standard `<button>` modal/drawer triggers used in many customer apps.
  4. **Transparent-ancestor CSS / geometry / font-quote mistakes (`~12–16` cases):** Authors read `getComputedStyle(wrapper).backgroundColor` -> `rgba(0, 0, 0, 0)` and converted transparent to `#000000`, compared quoted Chromium font-family strings verbatim, or guessed CSS grid classes instead of bounding-box geometry.
  5. **Mixed API-setup + browser-login `GET /me -> 401` noise:** When a spec signs in via a Node API helper first and then opens the browser to sign in via UI, the browser's initial unauthenticated `GET /me -> 401` occurs *after* the API `POST /login` in the flat trace, defeating pre-login `401` suppression in `v2/orchestrator/stage5/reach.ts`.

All five are general customer-app problems (SPA routers, multi-step setup flows, slug enums, design-system modals, mixed API/UI sign-in). None is specific to a reference target; no mechanism below names a bench target, route, field or label.

---

## Decision

All `SAFE-1` through `SAFE-8` invariants from `docs/adr/stage5-95pct-visibility-and-stage7-sharding.md` remain 100% binding: no `NOT_FOUND_IN_ASSERTION` repair, no live `getComputedStyle` values in Atlas or failure evidence, no oracle copying from `observed`, strict `SAFE-5` network quarantine, `32k` Turn-1 ceiling `<= 24,000` bytes / `8,000` tokens, `v2/prompts.ts` untouched, `20/20` TokenMart parity, honest denominators, zero target-app hardcoding in core `v2/`.

### 1. Firm decisions at a glance

| Item | Decision | Label |
| --- | --- | --- |
| `EXP-R2-01` | **Authoring rule only.** No `5.4b` matcher conversion, no `classify.ts` change, no new lint refusal. | **real** |
| `EXP-R2-02a` | Chained setup addition allowed only with a data-flow link (`B` uses `A`'s answer) + explicit field naming + documented on `A` only. | **real** |
| `EXP-R2-02b` | Case-only enum normalization bypasses `isStated` / `namesInSetup` only under a direct `400`/`422` + documented-enum proof. | **real** |
| `EXP-R2-02c` | Undocumented-key rename bypasses `namesInSetup` / `statedPiece` only with an identical value + documented target key. | **real** |
| `EXP-R2-03` | New, separate plain-button tier behind an intent-verb gate; only `dialog`/`alertdialog` results are recorded; Atlas version `2 -> 3`. | **real** |
| `EXP-R2-04` | Two short unconditional Web lines; CSS and layout lines are conditional; strict tolerances (`< 0.5px`, `< 0.01`). | **real** |
| `EXP-R2-05` | Proxy records `client: 'browser' \| 'node'` from Fetch-Metadata header presence; additive suppression rule; shared-jar fallback. | **real** |
| Gate 1 slice | Unchanged slice design, sealed area untouched. | **bench-only** |

### 2. Locked Expected Specifications (**real**)

#### EXP-R2-01 — SPA Hidden-DOM Visibility: authoring rule only (firm)

**Decision: no `5.4b` conversion of `toHaveCount(0)` / `count() === 0` into `toBeHidden()`. `classify.ts` and `draft-guard.ts` stay byte-for-byte unchanged for this item.**

Why the guarded `5.4b` path is rejected (code-grounded):
1. A failed `toHaveCount(0)` prints only `Expected: 0` / `Received: N`. `classifyMessage` (`v2/orchestrator/stage5/classify.ts:200-207`) therefore classifies it as `app-suspect` (zone `oracle`), so it never reaches `5.4b`. Making it repairable would require turning an oracle failure into a script failure from evidence that cannot tell "mounted hidden" from "visible": that is a self-healing vector.
2. Proving hidden-only state would need a live visibility probe of the failure page, i.e. new live evidence feeding repair (violates the spirit of `SAFE-1`/`SAFE-6`).
3. The guard keeps every matcher except the closed `matcherReplacement` table for matchers Playwright lacks (`v2/orchestrator/stage5/draft-guard.ts:625-626`). `toHaveCount(0) -> toBeHidden()` is a weakening (DOM-absent ⊂ hidden-or-absent), so it stays refused.

What ships:
- **MUST** add exactly one unconditional, Web-only author line in `v2/orchestrator/stage5/prompts.ts` (inside the `kind === 'web'` block of `authorText`, not in API prompts, not in `buildDraftFixPrompt`). Reference text (≤ 210 bytes):
  `- A view, panel or control that a case calls hidden, absent or not shown: assert \`toBeHidden()\`, never \`toHaveCount(0)\`, which a mounted hidden element fails; count 0 only when the case says not in the DOM.`
- **Zero-self-healing proof:** `toBeHidden()` still fails on a *visible* control, so a visible-control defect (Gate 1C `web-employee-approve` shape: an `Approve` button exposed to the wrong role) is still killed. Mapping semantics are unchanged: `isNegativeMatcher` already treats `toBeHidden()` and `toHaveCount(0)` alike (`v2/orchestrator/mapping-ast.ts:1240-1243`), so stimulus and mapping gates see no difference.
- **Known, unchanged risk (not introduced here):** an absence matcher on a misspelled locator passes vacuously. This is identical for `toHaveCount(0)` and `toBeHidden()`; `SAFE-4`/`SAFE-6` keep governing locator names.
- **DEFER:** a static `spec_lint` advisory for `toHaveCount(0)` on hidden-wording cases.

#### EXP-R2-02 — Chained setup refusal, setup enum case-folding, undocumented setup key rename

**Common preconditions (all three, MUST):**
- **P1 setup-only:** every changed call satisfies `isSetup` on both sides (`setupCallsOf`, `v2/orchestrator/stage5/setup-call.ts:205`). A stimulus call, a call inside or after the stimulus step, a call whose answer an outcome check reads, or a call a check wants refused is never eligible (already enforced by `setupCallsOf`; the new paths MUST NOT bypass it).
- **P2 refusal statuses:** only `400` and `422` count as refusals, exactly as `refusalOf` does (`v2/orchestrator/stage5/draft-guard.ts:162`). `401`, `403`, `404`, `409` and every other status never enable a relaxation.
- **P3 recorded answers:** answers are matched with `recordedCallsOf` and bounded by `setupAnswerLimit` (`v2/orchestrator/stage5/setup-call.ts:253`). When the recorded answer carries `client` (`EXP-R2-05`), an answer with `client === 'browser'` never proves a new-path refusal (a page's own call to the same endpoint is not the spec's setup call). Existing paths keep today's behavior.
- **P4 case is not about it:** a relaxation is refused when `refusalsOf(testCase).is_about_one` is true **and** the case names the affected field (`namesField`) in any text.
- **P5 no new values from the application:** every new value comes from the spec text or the customer documents, never from a trace or a page (`SAFE-3`).
- **P6 additive code:** the new logic lives in new helpers called from `payloadJudgeOf` / `setupFieldProblem` / `setupChangeProblem`; every existing return path keeps its exact message text so existing guard tests stay green.

**2a — Chained setup refusal (add one documented field to an earlier `2xx` setup call).**
Today `refusalOf(A)` returns `null` for a call that answered `2xx` (`draft-guard.ts:166-167`), so any field added to `A` falls to the doc-bound path and is refused unless documented `required`. 2a adds a new `chainedRefusalOf(A, judge)` consulted only when `refusalOf(A)` is `null`. It returns a refusal whose `names(F)` is true only for fields that pass **all** of:
1. **Two distinct setup calls:** `A` and `B` are different `(method, path)` pairs, both setup (P1); `A` ends before `B` (`isOverBefore`), outside any loop.
2. **Data-flow link (the deterministic tie):** `sourceOf(<B's address or body argument>, ran.facts)` AND `sourceOf(<B's address or body argument>, now.facts)` (`setup-call.ts:50`, where `ran = allowed ?? old` is the text that produced the trace) each contain the corresponding `A.node` in `calls` and `open === false`, and `runsBefore(A, B)` holds on both sides. A `B` that did not use `A`'s answer in the recorded run never links (preventing a fix from fabricating a link in the same patch). If `B` uses answers of two or more setup calls that each document `F` on either side, the link is ambiguous and refused.
3. **Recorded outcome:** every in-limit recorded answer of `A` is `2xx`; every in-limit recorded answer of `B` is `400`/`422`; `B`'s first refusal index is greater than `A`'s answer index (P2, P3).
4. **Explicit naming only:** `B`'s refusal names `F` by a non-null `validation_fields[].field` (after `plainField`), by a key of its error-details shape, or by a *multi-word* field name in `error_code` / validation message. A single-word mention in message text (`date`, `name`) never suffices (today `refusedFields` also counts those, `v2/orchestrator/stage5/doc-bound.ts:219`; the chained path uses only the explicit subset).
5. **Documented on `A`, not on `B`:** `F ∈ documentedBodyFields(A)` and `F ∉ documentedBodyFields(B)` (if `B` documents `F`, the existing path repairs `B` itself).
6. **Pure addition:** `F` is a new property written in `A`'s own payload literal (the `payloadJudgeOf` path, `draft-guard.ts:262`), not sent by `A` before, and not reached through a spread or a helper argument (`handedOverProblem` keeps refusing new parts of a spread, `draft-guard.ts:367`). No existing field of `A` changes, moves or is renamed in the same fix.
7. **Value rules:** `after.is_plain`, not `''`, keeps every documented rule of `F` on `A`'s endpoint (an enum value must be a member), and `namesField(testCase, F)` is false (any case text, stricter than `namesInSetup`).
8. **Cap:** at most the fields `B`'s refusal explicitly names, and never more than 3 additions per fix. The documented-`required` condition of `setupChangeProblem` (`doc-bound.ts:260`) is replaced, for chained additions only, by the explicit-naming proof of step 4.
9. **Unrelated `2xx` setup calls stay locked:** a field added to any `2xx` setup call `C` without a chained proof keeps today's verdict exactly (`payloadChangeProblem`).
10. A chained addition accepted by an earlier allowed fix stays admitted when its token text is unchanged (same rule as today's `repaired`).

**2b — Setup enum case-only normalization.**
Today two checks block `'Meals' -> 'meals'`: `namesInSetup` refuses first when setup prose names the field (`doc-bound.ts:251-252`), then `statedPiece` refuses because `isStated` lowercases both sides (`doc-bound.ts:65, 76-84`), so *every* case-only change counts as "stated". 2b adds one exemption, evaluated before those two checks, that applies only when **all** hold:
1. A direct refusal: `refusalOf(call)` is non-null from a recorded `400`/`422` of this exact setup call (a chained refusal never enables 2b).
2. `before.constant` and `after.constant` are both strings, `before !== after`, `before.toLowerCase() === after.toLowerCase()` **and** `before.toUpperCase() === after.toUpperCase()`, and their code-point lengths are equal.
3. The field has a documented `enum` rule; `keepsRule(enum, after) === true`, `keepsRule(enum, before) === false`, and exactly one enum entry case-folds to `before` (an enum listing `meals` and `MEALS` is ambiguous and refused).
4. `after` keeps every other documented rule of the field.
5. The changed literal is written in place in the setup request payload, or is a helper argument whose `handedTo` places are all setup fields (`v2/orchestrator/stage5/setup-argument.ts:83`). A named constant whose declaration changes is admitted only when every reference to it is a field of a setup request; a constant that also reaches an `expect(...)`, an action, a non-setup request or a condition is refused (the token text of an assertion argument does not change when only its declaration does, so this rule closes that loophole for the new path).
6. P4 holds. `payloadChangeProblem` (non-setup, doc-bound) is untouched, so a stimulus or outcome call keeps refusing `'Meals' -> 'meals'` via `isStated`.

**2c — Undocumented setup key rename.**
Today a rename is refused by `namesInSetup` on either name (`doc-bound.ts:251`), by `statedPiece` on the unchanged value (`:255`), and requires a documented `required` target (`:260`). 2c adds one exemption that applies only when **all** hold:
1. A direct refusal (`400`/`422`) of this exact setup call.
2. `documentedBodyFields(call)` is non-empty; `oldKey` is not documented, and is not the parent of a documented field (no documented field starts with `oldKey.` or `oldKey[`); `newKey` is documented. Names compare after `plainField`.
3. The value is identical: equal `constantOf` on both sides, or (both non-constant) identical token text and identical non-null `piecesOf`.
4. `newKey` is documented `required: true` **or** the refusal names `newKey` explicitly (2a step 4 subset).
5. The rename is a flat property of the request's own payload literal (`payloadJudgeOf`; nested renames stay refused, `draft-guard.ts:294`); `newKey` was not sent before and `oldKey` is not still sent (existing `draft-guard.ts:314`); not behind a spread.
6. At most one undocumented-key rename per setup call per fix, unless the refusal explicitly names every new key.
7. P4 holds for both names. Under these conditions `namesInSetup(oldKey|newKey)` is skipped, and `statedPiece(before)` is skipped only for runtime values (`constant === undefined`, e.g., `new Date(...).toISOString().slice(0, 10)` whose pieces include `"10"`), while case-stated constant values keep their key (preserving existing guard tests unmodified). A request function shared by setup and a later call is not setup (P1), so it is never renamed.

**`5.4b` prompt (MUST, append-only):** the documents-gated setup rule in `buildDraftFixPrompt` (`v2/orchestrator/stage5/prompts.ts:377`) gets one appended sentence (≤ 260 bytes, existing text byte-identical), e.g. *"A 2xx setup call whose answer a later refused setup call uses may get the documented field that refusal names. A setup value may change only its letter case to the documented one, and an unknown key may become the documented key with the same value."*

#### EXP-R2-03 — Safe plain-button overlay discovery under `SAFE-5`

- **MUST NOT change `overlayTriggers`** (`v2/broker/page-structure.ts:151`): its output stays byte-identical, because `G0-P2-09` asserts that `<button>Nothing announced</button>` and `<button aria-haspopup="false">Plain</button>` are never clicked (`v2/test/stage5-package2-visibility.test.ts:533-550`).
- **MUST add** `plainOverlayTriggers(elements, primary)` and `overlayCandidates(elements)` in `v2/broker/page-structure.ts`. `overlayCandidates` returns `overlayTriggers(elements)` followed by `plainOverlayTriggers(...)`, and `probeOverlays` uses it both for the initial list and for the per-probe re-derivation (`v2/broker/page-probes.ts:369, 400`).
- A **secondary candidate** is an element where all hold:
  - `tag === 'button'`, `role === 'button'`, `shown`, not `disabled`, non-empty name, not `aria-expanded="true"`, no `aria-haspopup` / `aria-controls` (those are primary);
  - `!maySubmit` and `!navigates` (existing helpers; `maySubmit` also covers an implicit submit inside a `<form>`);
  - no ancestor with role `navigation`, `banner`, `contentinfo`, `tablist`, `row`, `gridcell`, `cell`, `rowheader`, `columnheader`, `table`, `grid` or `treegrid` (excludes nav, header/footer, tabs, pagination inside `nav`, sort headers and data-dependent row actions);
  - none of `aria-pressed`, `aria-selected`, `aria-current`, `aria-sort` on the element (toggle chips, filters, current page);
  - name does not match `DESTRUCTIVE_NAME_RE` and does not match a new secondary-only `COMMIT_NAME_RE` = whole words `save|submit|confirm|apply|post|send|pay|charge|transfer|reset|clear|publish|upload|import|export|download|duplicate|restore|undo|retry|refresh|sync|enable|disable|activate|deactivate|lock|unlock|close|dismiss`;
  - **intent gate:** the folded name starts with an open/compose verb, `OPEN_INTENT_RE` = `^(?:\+\s*)?(?:add|new|create|edit|view|open|details|preview|invite|compose|configure|manage)\b`. Names such as `Next`, `2`, `Sort`, `Filter`, `Plain`, `Nothing announced` never qualify.
- Dedupe by folded name; drop names equal to any primary trigger name; sort by folded name then document index. Total probes per route stay `MAX_OVERLAY_PROBES = 3`: primary first, secondary only fills the remaining slots.
- **Recording rule:** `openedOverlay` is *not* null-safe for this purpose: it returns a `generic` container when only new named controls appear (`page-structure.ts:209-219`). A secondary probe is recorded only when `opened.overlay.container.role` is `dialog` or `alertdialog`; otherwise nothing is recorded (also when `writes_blocked`). Records stay structure-only (`OverlayRecord`, no text).
- **Address change:** today any address change discards every record (`page-probes.ts:415-417`). A secondary click that changes the address ends probing; its own outcome is dropped, and the records gathered before it are returned when `look.unchanged()` holds. A primary click that changes the address keeps today's `'discarded'` behavior.
- **Time:** constants unchanged (`MAX_OVERLAY_PROBES = 3`, `OVERLAY_PROBE_TIMEOUT_MS = 4,000`, `OVERLAY_TOTAL_TIMEOUT_MS = 15,000`); the worst case equals today's three probes.
- **Quarantine:** `quarantine`, `silenceRunningCode`, `isQuarantined` and the `Escape` close check are unchanged (`SAFE-5`).
- **Atlas cache:** the atlas file is reused per `(version, app_build_sha256, profile_sha256)` (`v2/orchestrator/stage5/atlas.ts:269`). An unchanged build would serve a version-2 atlas without plain-button overlays, so `Stage5Atlas.version` MUST move `2 -> 3` (type, writer, loader). The record schema is unchanged. Only two existing test edits are allowed: `G0-P2-13` line 686 expects `3`, and `v2/test/day16-portfolio-docs.test.ts` registers this ADR in `ADR_FILES`.

#### EXP-R2-04 — Effective CSS and layout authoring (no live style leakage, `SAFE-2` intact)

**Budget facts at `3326ae6`:** the web author overhead is `2,919` tokens (TokenMart profile) and the API overhead `2,252`. The growth test allows at most `2,741 + 300 = 3,041` web tokens and pins the API value (`v2/test/stage5-package2-visibility.test.ts:908-914`). So only **122 web tokens** remain for every unconditional addition.

- **Unconditional Web lines (total cap: web overhead ≤ `3,020` tokens; API stays exactly `2,252`):**
  1. the `EXP-R2-01` line (≈ 69 tokens);
  2. `- Assert a value directly, never \`expect(ok ? 'yes' : 'no').toBe('yes')\`.` (≈ 25 tokens).
- **Conditional lines** (counted by `conditionalPromptTokens`, so `planAreaPackets` takes their room from the atlas share, `v2/orchestrator/stage5/plan.ts:241`; dropped first by the `withoutConditional` fallback):
  - Appended to `LOOK_LINES` (gated by the existing `LOOK_RE`; the two existing strings stay byte-identical):
    - `- A background of \`rgba(0, 0, 0, 0)\` is transparent, never #000000: compare the first ancestor whose background-color is not transparent with the color of the case.`
    - `- font-family: compare its first family, without quotes and case, with the font of the case. A length in px may differ from the case by less than 0.5px, a unitless ratio by less than 0.01, and no more.`
  - New `LAYOUT_LINES` gated by a new `LAYOUT_RE` (whole words: `columns?`, `grid`, `stack(?:ed|s)?`, `side[\s-]by[\s-]side`, `layout`, `inline error`, `below the field`, `beneath`):
    - `- Columns, stacking and a message below a field: compare getBoundingClientRect() (equal top within 2px for one row, a larger top for each stacked card, the message top >= the field bottom - 2), never class names or grid-template-columns.`
- **Loophole closed:** the earlier draft allowed `<= 1px` / `<= 0.05`, which would pass a `1px` vs `2px` border defect. Lengths compare with `|actual - expected| < 0.5` (rounding only), unitless ratios with `< 0.01`. Font compare uses the first family only: a match anywhere in the fallback stack would hide a wrong primary font. Only a fully transparent background is skipped (no alpha blending). A case-stated count (e.g. "3 columns") is still asserted exactly.
- These lines read the page only at test runtime, against a value the case states; nothing enters the Atlas or fix evidence (`SAFE-2`), and `v2/visual-capture-worker.ts` stays the only `getComputedStyle` call site in core code.

#### EXP-R2-05 — Source-aware pre-login `401` suppression

- **Grounding:** `startDiagnosticRecorder` starts one proxy per origin (`v2/orchestrator/stage5/diagnostic-recorder.ts:620-623`). Pages are proxied only when the web and API origins match (`recordableTargets`, `:656-662`), so browser and Node traffic share one listener: the port cannot tell them apart.
- **Signal (MUST):** in `handle`, set `client = 'browser'` when the request carries a `sec-fetch-site` header (Chromium sends `sec-fetch-site` to the loopback proxy, whereas Node v24 global `fetch` sends `sec-fetch-mode: cors` without `sec-fetch-site`), else `client = 'node'` (Playwright `APIRequestContext`, including `page.request`, and Node HTTP clients send no `sec-fetch-site`). Only presence is read; no header name or value is stored (the "no header is ever kept" rule holds). Calls refused on `connect`/`upgrade` get no `client`.
- **Schema:** `DiagnosticCall` gets optional `client?: 'browser' | 'node'`. `isDiagnosticCall` accepts a missing field and rejects any other value. `DiagnosticTrace.version` stays `1`, because older traces stay readable and fall back to the legacy rule. `formatDiagnosticSummary` does not render `client`, so the `5.4b` budget is unchanged.
- **Rule in `reach.ts` (purely additive):** a call is a pre-login question when `legacy(call)` (today's `asksWhoIsThere`, `v2/orchestrator/stage5/reach.ts:128-131`) **or** all of:
  - `call.client === 'browser'`, `method === 'GET'`, `status === 401`;
  - a later browser sign-in exists (`signsIn(other) && other.client === 'browser' && other.index > call.index`), and the call comes before the first one;
  - the spec source does not share the browser's credentials with Node calls: no `page.request`, `context.request`, `.request.` on a page or context root, `storageState`, `addCookies`, `setExtraHTTPHeaders`, `extraHTTPHeaders`, `addInitScript`, `localStorage` or `sessionStorage`. With any of these, only the legacy rule applies.
- Never suppressed: `403`, non-`GET` methods, a Node `GET 401`, and a browser `GET 401` after a browser sign-in. `forbiddenCalls` and `ownRefusals` both use the combined predicate.
- **DEFER:** a sign-in that answers with a `303` form redirect is not a `2xx` and is still not counted by `signsIn` (unchanged).

### 3. Prompt budget ledger (`32k` Turn-1 ceiling: 8,000 tokens / 24,000 bytes)

| Addition | Where | Gate | Cost (approx.) |
| --- | --- | --- | --- |
| Hidden-view rule | author, Web | unconditional | ≈ 69 tokens |
| Direct-assertion rule | author, Web | unconditional | ≈ 25 tokens |
| Background + font/numeric lines | author, Web | `LOOK_RE` | ≈ 123 tokens |
| Layout geometry line | author, Web | `LAYOUT_RE` | ≈ 80 tokens |
| Setup repair sentence | `5.4b` fix | documents present | ≤ 260 bytes of the fixed part |

Hard limits: web overhead ≤ `3,020` tokens, API overhead `== 2,252`, every existing budget test green **unmodified** (`SAFE-7` list plus `G0-P2-16` and the 900-byte growth test).

---

## 3.5 Concrete Gate 0 Test Contract Table (`$0`, deterministic, blocking)

All new tests go in one new file, `stage5-round2.test.ts`, under the v2 test directory. Fixtures are synthetic and target-agnostic (generic routes such as `/records`, generic fields). No fixture reads `scenarios/`, `bugs/` or any answer key. Browser tests use the existing real-Chromium helpers of `stage5-package2-visibility.test.ts`.

### EXP-R2-01

| ID | Fixture | Exact verdict / output |
| --- | --- | --- |
| `G0-R2-01` | Web and API author prompts (TokenMart profile and a visitor profile) | Web prompt contains the hidden-view line once; API prompt and `buildDraftFixPrompt` text do not |
| `G0-R2-02` | Draft fix that changes `toHaveCount(0)` to `toBeHidden()`, to `not.toBeVisible()`, and `expect(await l.count()).toBe(0)` to `toBeHidden()` | `checkDraftFix(...).ok === false` for all three; for both `toHaveCount(0)` variants the problem starts `an assertion was changed, moved or removed` and names `the matcher toHaveCount became ...` |
| `G0-R2-03` | `classifyFailure` on `expect(locator).toHaveCount(expected)` with `Expected: 0` / `Received: 1` (visible-`Approve`-button shape) | `class: 'app-suspect'`, `zone: 'oracle'`, no repair |
| `G0-R2-04` | Real Chromium: one page with a visible `Approve` button, one with it `hidden`/`display:none`, one without it; spec `await expect(getByRole('button', { name: 'Approve' })).toBeHidden()` | visible: **fails**; mounted-hidden: passes; absent: passes |

### EXP-R2-02

| ID | Fixture | Exact verdict / output |
| --- | --- | --- |
| `G0-R2-05` | 2a positive: setup `A = POST /records` (`201`), `B = POST /records/{id}/submit` uses `A`'s `id`, `B` answers `422` with `validation_fields: [{ field: 'receiptRef' }]`; contract documents `receiptRef` (optional) on `A` only; fix adds `receiptRef: 'r-1'` to `A`'s literal | `ok === true` |
| `G0-R2-06` | 2a refusals, one fixture each: (a) `B` inside the stimulus step; (b) `B` after it; (c) `B` named only by a single-word message (`"date is invalid"`); (d) `F` documented on `B` too; (e) `B`'s address not derived from `A`; (f) two setup calls both feed `B` and both document `F`; (g) fix also changes an existing field of `A`; (h) fix adds an unnamed second field; (i) the case names `F`; (j) `B` answers `401`/`403`/`404`/`409`; (k) field added to an unrelated `2xx` setup call `C`; (l) value breaks `F`'s documented enum; (m) `F` added through a spread helper argument; (n) `B`'s only refusal has `client: 'browser'` | every case `ok === false`; (k) returns today's exact `payloadChangeProblem` message |
| `G0-R2-07` | 2b positive: setup `400` naming `category`, enum `[meals, travel]`, `'Meals' -> 'meals'` in place; case prose says "Meals" and its setup text names `category` | `ok === true` |
| `G0-R2-08` | 2b refusals: (a) `'Meals' -> 'travel'`; (b) the same change on a stimulus call; (c) no recorded `400`/`422`; (d) only a chained refusal; (e) enum lists `Meals`; (f) enum `[meals, MEALS]`; (g) a `const` shared with an `expect(...)`; (h) the case is about a refusal and names `category`; (i) `'Straße' -> 'STRASSE'` (fold mismatch) | every case `ok === false`; (b) message `the case states "Meals", ...` unchanged |
| `G0-R2-09` | 2c positive: setup `400` with `error_code: 'EXPENSE_DATE_REQUIRED'`, sent `{ date: d }` -> `{ expenseDate: d }`; `date` undocumented, `expenseDate` documented required; prose mentions "date" | `ok === true` |
| `G0-R2-10` | 2c refusals: (a) `oldKey` documented; (b) `newKey` undocumented; (c) value changes with the rename; (d) rename on a non-setup call; (e) no refusal recorded; (f) `newKey` neither required nor named; (g) `oldKey` parent of a documented nested field; (h) nested rename; (i) two renames, refusal names one; (j) empty `documentedBodyFields`; (k) the case is about a refusal and names `date` | every case `ok === false` |
| `G0-R2-11` | `buildDraftFixPrompt` with documents | setup sentence present once; existing line text a prefix of the new line; prompt `<= MAX_DRAFT_FIX_PROMPT_BYTES` |

### EXP-R2-03

| ID | Fixture | Exact verdict / output |
| --- | --- | --- |
| `G0-R2-12` | Page with `<button>New record</button>` opening `role="dialog"` with labelled fields and buttons, plus text such as `Total 42` | one record: trigger `{ button, 'New record' }`, container `dialog`, controls structure-only; atlas file has no dialog text |
| `G0-R2-13` | Noise page: `Next`, `2` in `nav`, sort button in `columnheader`, `Edit` in a table `row`, chip with `aria-pressed`, header/footer buttons, `Save`, `Apply`, `Reset`, `Delete`, `Approve`, a form button without `type`, `Plain`, a disabled and a hidden `New` button | `plainOverlayTriggers` returns `[]`; `window.clicked` stays `[]`; probes return `[]` |
| `G0-R2-14` | 2 ARIA triggers + plain `New a`, `Add b`, `Add b` (duplicate), `Create c`; two render orders | exactly 3 probes: both ARIA first, then `Add b`; identical record bytes across orders |
| `G0-R2-15` | Plain `View panel` that reveals an inline section and new buttons (no dialog), and `Open menu` that opens `role="menu"` | no record for either |
| `G0-R2-16` | Plain `New entry` whose click POSTs; plain `Edit page` whose click calls `history.pushState`; one primary menu before them | POST: no server hit, no record; pushState: probing stops, the primary record is returned (not `'discarded'`); total time `< OVERLAY_TOTAL_TIMEOUT_MS + 2_000` |
| `G0-R2-17` | Existing `G0-P2-05`..`G0-P2-12` fixtures | pass unchanged; `overlayTriggers` output byte-identical |
| `G0-R2-18` | Atlas cache | written atlas has `version: 3`; a version-2 file is not read (pages captured again) |

### EXP-R2-04

| ID | Fixture | Exact verdict / output |
| --- | --- | --- |
| `G0-R2-19` | `packetPromptOverheadTokens` with the TokenMart profile | web `<= 3_020`; API `=== 2_252`; the 900-byte growth test and `G0-P2-16` pass unmodified |
| `G0-R2-20` | Cases with and without look / layout wording; `32k` packet with both | look lines only with `LOOK_RE`, layout line only with `LAYOUT_RE`; existing `LOOK_LINES` strings unchanged; prompt `<= 24_000` bytes; the tight-ceiling fallback drops all conditional lines |
| `G0-R2-21` | Text of the new lines | contains `less than 0.5px`, `less than 0.01`, `first family`; no `1px` / `0.05` tolerance; no page value; `G0-P2-17` passes unchanged |

### EXP-R2-05

| ID | Fixture | Exact verdict / output |
| --- | --- | --- |
| `G0-R2-22` | Recorder with real Chromium `fetch`, `APIRequestContext` (`request` and `page.request`) and plain Node `http` against one same-origin target | `client` is `browser`, `node`, `node`, `node`; trace JSON holds no `sec-fetch` text; `formatDiagnosticSummary` output has no `client` key |
| `G0-R2-23` | `forbiddenCalls` on `[node POST /login 200, browser GET /me 401, browser POST /login 200]` | the `401` is excluded |
| `G0-R2-24` | Same trace with: (a) no `client` fields; (b) `page.request` in the spec source; (c) the `401` after the browser sign-in; (d) a Node `GET 401`; (e) a browser `POST 401`; (f) a browser `GET 403` | the call is included in every case; legacy-only traces give today's results |
| `G0-R2-25` | `isDiagnosticRun` | accepts a trace without `client`; rejects `client: 'proxy'` |

### Cross-cutting

| ID | Fixture | Exact verdict / output |
| --- | --- | --- |
| `G0-R2-26` | Cheating-patch corpus: each R2 relaxation applied to a stimulus call, to an outcome check, or to a case-stated value | every patch refused |
| `G0-R2-27` | Grep of the changed core files for reference-target names, routes and fields | none |
| `G0-R2-28` | Full `./scripts/ci.sh` | exit `0`, `0 fail`, `0 todo`, `20/20` TokenMart parity, `./scripts/privacy-check.sh` OK |

---

## Code-Grounding Corrections (first draft -> locked)

| First-draft assumption | Code at `3326ae6` | Locked correction |
| --- | --- | --- |
| Setup refusals are any `4xx` | `refusalOf` counts only `400`/`422` (`draft-guard.ts:162`) | P2: `400`/`422` only |
| 2a can attach `B`'s refusal to `A` | `refusalOf(A)` is `null` for a `2xx` call (`draft-guard.ts:166-167`) | New `chainedRefusalOf` with a `sourceOf` data-flow link |
| 2a: refusal message naming is enough | `refusedFields` also names single-word fields from message text (`doc-bound.ts:219`) | Explicit naming only (field, details key, multi-word code/message) |
| 2a via helper arguments | New spread parts are refused (`draft-guard.ts:367`) | 2a only in `A`'s own payload literal |
| 2b: admit "even if prose capitalized it" | `isStated` lowercases (`doc-bound.ts:65, 76-84`); `namesInSetup` refuses first (`:251-252`) | Exemption before both, only under a direct refusal + documented-enum proof |
| 2b: value changes are local | An assertion's token text stays the same when only a shared `const` changes | `const` admitted only when every reference is a setup field |
| 2c: only `documentedBodyFields` matters | Rename also needs `required` (`doc-bound.ts:260`); `statedPiece` checks the value (`:255`) | Required or explicitly named; skip `statedPiece` only with an identical value |
| 2c: "AST-identical" | An identifier can keep its text while its declaration changes | Equal `constantOf`, or equal token text + `piecesOf` |
| 2c: any rename shape | Nested payloads return `undefined` (`draft-guard.ts:294`) | Flat renames only |
| R2-03: extend `overlayTriggers` | `G0-P2-09` requires `Plain` / `Nothing announced` never clicked | Separate `plainOverlayTriggers` + intent-verb gate |
| R2-03: `openedOverlay` returns `null` without a container | It returns a `generic` record for new controls (`page-structure.ts:209-219`) | Secondary records only for `dialog`/`alertdialog` |
| R2-03: `type="submit"` exclusion | `maySubmit` also covers implicit submit in forms | Use `maySubmit`, `navigates` |
| R2-03: commit verbs via `DESTRUCTIVE_NAME_RE` | It lacks `save`, `apply`, `reset`, `clear`, ... | Secondary-only `COMMIT_NAME_RE`; primary unchanged |
| R2-03: address change harmless | Any change discards all records (`page-probes.ts:415-417`) | A secondary change keeps the earlier records |
| R2-03: Atlas version may stay `2` | Cache key includes the version (`atlas.ts:269`) | Bump to `3`; `G0-P2-13` line 686 updated |
| R2-04: room for four unconditional rules | 122 web tokens left; API pinned at `2,252` (`stage5-package2-visibility.test.ts:908-914`) | Two unconditional lines; CSS/layout conditional |
| R2-04: `<= 1px` / `<= 0.05` tolerance | Would pass a `1px` vs `2px` defect | `< 0.5px` / `< 0.01`; first font family only |
| R2-05: proxy port tells the source | One proxy per origin (`diagnostic-recorder.ts:620-623`) | Fetch-Metadata header presence |
| R2-05: per-client login state is enough | `page.request` shares the browser jar without Fetch-Metadata | Shared-credential AST fallback to the legacy rule |
| R2-05: trace schema change needs a version bump | `isDiagnosticCall` ignores extra keys (`diagnostic-recorder.ts:78-91`) | Optional `client`, version stays `1` |
| R2-01: guarded `5.4b` conversion | Failure is `app-suspect`/`oracle` (`classify.ts:200-207`); matcher change refused (`draft-guard.ts:625-626`) | Authoring rule only |

---

## Gate 0 & Gate 1 Criteria (**real** for Gate 0; **bench-only** for Gate 1)

- **Gate 0 (`$0` deterministic, blocking):** every `G0-R2-*` test above green, full `./scripts/ci.sh` exits `0` (`0 fail`, `0 todo`, `20/20` TokenMart parity, `./scripts/privacy-check.sh` OK), all existing `SAFE-*`, `G0-P2-*` and `EXP-P1..P4` tests green. The only allowed existing-test edit is `G0-P2-13` line 686 (`2 -> 3`).
- **Gate 1 (`$0` OpenCode, small slice, bench-only):** re-run Gate 1A (4 tuning areas + 1 sealed area) targeting `>= 90–95%` with zero regression on sealed `expense-rejection` (`>= 30/32`), `0` timeouts, Gate 1C `6/6` (`0` self-healing, including `web-employee-approve`, `web-budget-figure`, `web-finance-banner`) and Gate 1B `32k` `<= 24,000` bytes. If the sealed area regresses, stop and pick a new sealed area; never tune on it. Results: `[not measured: pending Gate 1 Round 2]`.

---

## Consequences

- **Positive:** Targets the 5 general-market failure modes measured in Gate 1A/1B (~56 of 65 remaining failures in the hardest areas) without relaxing any oracle or anti-self-healing guard. Every relaxation needs proof from the customer's documents plus a recorded `400`/`422`, and the oracle path (`classify.ts`, matcher table, absence-scope rules) is untouched.
- **Trade-offs & Limits:**
  - The intent-verb gate misses plain buttons with other names (e.g. "Request reimbursement"); those pages keep today's `overlays`.
  - Atlas version 3 recaptures every page once per build (`$0`, browser time only).
  - The hidden-view fix depends on authors following the prompt; no repair loop catches a missed case.
  - 2a needs a data-flow link; a chained setup without one stays a finding.
  - Live stability and kill impact remain `[not measured: pending Gate 1 Round 2]`.
- **Deferred:** a `spec_lint` advisory for `toHaveCount(0)` on hidden-wording cases; counting `303` form sign-ins in `signsIn`; nested-key and spread-argument renames; non-`dialog` drawers (e.g. `complementary`) for the secondary tier.
