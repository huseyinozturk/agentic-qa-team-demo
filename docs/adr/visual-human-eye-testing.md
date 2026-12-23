# Visual ("human-eye") testing: a standalone, design-driven module

*Owner-approved 17 Dec 2026. Step 1 (capture and basic sanity) is implemented in `v2/visual-check.ts` and `v2/visual-capture-worker.ts`. Step 2 (pluggable automated comparison, deterministic output gate, budget caps and the bench-only calibration harness) is implemented in `v2/visual-compare.ts` and `v2/evals/visual-defects/` and verified only with deterministic fake comparers in CI (`v2/test/visual-compare.test.ts`). A bench-only end-to-end visual bench (`v2/evals/visual-bench/`, section 7) drives the whole module against a local TokenMart Golden Design server with planted defects. Screens without a current design and approved live baselines (section 8) were added on 23 Dec 2026 as Phase 2 of the [onboarding roadmap](startup-onboarding-roadmap.md). No live multimodal comparison or calibration has run, no production comparison adapter is bundled, and none runs without owner approval.*

## Context

Functional web tests prove that buttons work and APIs return the right data, not that the screen looks right to a real user. A functional suite can pass while text is cut off, a button overlaps another element, an image fails to load, or the implemented screen drifts away from the approved design.

Trying to weave visual inspection deep into every stage of the 9-role functional pipeline (test schemas, AST assertion mapping, spec files, triage gates, and exit codes) makes the system unnecessarily complex and fragile. Visual testing needs a simpler boundary: **a standalone module driven by design references**.

## Decision

Build **visual ("human-eye") testing** as a **standalone, opt-in module** (**real**) that leaves the existing 9-role functional pipeline (`v2/roles.yaml`), `TestCase.type`, AST mapping, and frozen `e2e/` harness untouched.

### 1. Declared screens are the prerequisite (**real**)

- Visual testing runs only on declared screens, and a design is the preferred reference. Section 8 covers screens whose design is outdated or missing. Each screen to inspect is declared under `inputs/visual-refs/` with:
  - the reference design image (PNG exported from the team's design tool; required in `screens.json` version 1);
  - a small screen entry (`screen_id`, `route`, `viewport`, optional `mask_selectors` for dynamic or sensitive regions).
- If a workspace has no `inputs/visual-refs/`, visual testing simply does not run (`$0` cost, zero overhead).

### 2. Two ways to trigger (**real**)

1. **Standalone command:** run visual checks on their own (`node v2/cli.ts visual-check --workspace <dir>`) whenever a designer, developer, or QA wants a quick visual check against the running app.
2. **Optional part of a suite run:** attach it to an existing suite run (`--with-visual`, e.g. on nightly or release runs) without changing how functional `smoke`, `regression`, or `api` specs execute.

### 3. Three-step pipeline (**real**)

1. **Capture (`$0`, deterministic):**
   - For each declared screen in `inputs/visual-refs/`, launch Playwright inside the runner jail, open the route at the declared viewport, disable animations/caret, apply optional `mask_selectors`, and save the live screenshot to the external workspace (`work/visual-evidence/` — never committed to git, honoring `scripts/privacy-check.sh`).
   - A screen that names an `actor` of the target profile is captured signed in (`v2/orchestrator/capture-session.ts`); when the sign-in cannot be proven, the check fails instead of capturing the sign-in page. Elements that show a credential or a session value are masked. In a project every screen, guest screens included, uses the web address and the egress rules of the target profile; only a bench workspace without a stored profile falls back to the default loopback address. `--allow-remote-target` reaches a host that the target profile allowlists.
   - Run three simple zero-token sanity checks on the rendered page: broken images (`naturalWidth === 0` on visible images), horizontal page overflow (`scrollWidth > clientWidth`), and blank/unmounted page.
2. **Compare (Multimodal Vision Model — opt-in, budget-capped):**
   - Send two images side by side to a vision model (chosen from a different model family than spec producers, under existing budget caps): **(a) Reference Design PNG** and **(b) Live Screenshot PNG**.
   - Ask one focused question: where does the live screen diverge from the design or look broken to a human user (clipped text, misaligned layout, missing/broken components, contrast or readability issues)?
   - Validate the model's JSON response with a simple deterministic gate: every finding must reference a real `screen_id`, a severity (`blocker | major | minor`), a defect category, and a short grounded observation.
3. **Report & Human Decision:**
   - Write a clean side-by-side visual report (JSON + human-readable summary linking design vs live screenshot) and surface advisory highlights to the owner (`v2/inbox.ts` / report output).
   - **No self-healing:** the visual module never edits app code, functional specs, or design baselines.
   - **Advisory by default:** visual findings do not break functional CI exit codes during rollout; teams can opt in to blocking release gates on `blocker` findings only after calibration.

### 4. Simple, hard security boundaries

- **Isolated from functional core:** the visual module lives outside the 9 functional roles and never writes into `e2e/` or `work/evidence/`. A clean visual check can never override a failing functional test.
- **Untrusted screen content (visual prompt injection):** text rendered inside a screenshot is treated as untrusted data, never instructions. The vision step has no shell access, no code-write access, and produces only structured JSON.
- **PII & workspace hygiene:** sensitive areas are masked before capture via `mask_selectors`; files are read/written through `v2/orchestrator/safe-fs.ts` (no symlinks, bounded file sizes); raw screenshots stay in the external workspace and are never committed to the repository.

### 5. Two-step build plan (one standalone module)

Rather than two separate product phases, the module is built in two sequential steps:

- **Step 1 — Capture & Basic Sanity (`$0` model, real):**
  1. Add `inputs/visual-refs/` config + PNG validation (magic bytes, size limit, safe filenames).
  2. Build the standalone Playwright screen capture + 3 zero-token sanity checks (broken image, horizontal overflow, blank page) writing to `work/visual-evidence/`.
  3. Wire `visual-check` CLI command (`v2/cli.ts`), optional `--with-visual` suite hook, and a side-by-side HTML/JSON artifact summary for human review.
  4. Add deterministic CI tests (no live LLM calls).
- **Step 2 — Automated Visual Comparison & Calibration (real + bench-only check):**
  1. Add a pluggable comparison step (`Design PNG` vs `Live PNG`) behind a deterministic schema/screen-id gate and budget caps:
     - **Default (open/portable):** a cross-family multimodal VLM (such as an open-weights UI-strong VLM like Qwen2.5-VL or a company-approved frontier vision model) that understands semantic design intent even when live data differs from mockup text.
     - **Optional `$0` pre-filter:** local perceptual similarity metrics (such as DISTS or LPIPS) may skip unchanged screens on deterministic/mocked views before calling a VLM.
     - **Enterprise adapter option:** organizations already licensed for dedicated Visual AI engines (such as Applitools Eyes or Percy) can plug them behind the same comparison boundary.
  2. Add a small **bench-only** evaluation fixture set under `v2/evals/` (HTML pages rendered at test time — no committed PNGs) to measure catch rate and false-positive rate before enabling optional blocking on release gates.

### 6. Step 2 as implemented (verified with deterministic fakes only)

- **Adapter seam (real):** `v2/visual-compare.ts` defines one `VisualCompareAdapter` (`vlm`, `enterprise-visual-ai` or `fake`). The module is transport-free; an adapter is external unless it declares `external: false`, and an external adapter runs only with owner approval (`ownerApprovedExternal: true`, CLI `--allow-external-visual-compare`). No provider adapter ships yet, so `visual-check --compare` without an injected adapter exits 3 and spends nothing.
- **Cross-family rule (real):** families are normalized with `v2/evals/judge.ts`; an empty, unknown or ambiguous family, or a model id that names another family, is refused, and a `vlm` from the `automation-web` producer family in `v2/roles.yaml` is refused. An enterprise engine declares a vendor label; if the label or model id names a model family, the same rule applies.
- **`$0` pre-filters and budget (real):** identical design and live SHA-256 skip the adapter; an optional perceptual pre-filter hook (DISTS, LPIPS or similar, supplied by the team; no ML dependency is bundled) may skip a screen. Caps on adapter calls, USD, tokens and image bytes are checked before every call, and a reached cap marks the remaining screens `skipped_budget`.
- **Output gate (real):** a versioned rubric frames both images and any on-screen text as untrusted data. The gate admits only `screen_id` (the requested one), at most 20 findings (severity, category, bounded summary and evidence, optional in-bounds region) and quoted on-screen instructions with `acted_on: false`. Override, pass and host-bound fields, unknown or prototype keys and non-JSON values are refused; text is made single-line, host home paths are scrubbed and secrets are redacted. Hashes, rubric, adapter, model, family and usage are bound from host state.
- **Report (real):** `report.json` gains a `comparison` block and `report.md` an escaped "Visual comparison (advisory)" section. The status is `advisory_findings` when Step 1 or Step 2 found something; comparison findings never clear or downgrade a sanity finding, never create an inbox decision and never change an exit code. `--with-visual` stays Step 1 only.
- **Calibration (bench-only):** `v2/evals/visual-defects/fixtures.ts` holds six self-contained HTML pairs (data-only variance, identical pages, missing checkout button, clipped heading, misaligned card, broken layout with an on-screen prompt injection). `v2/evals/visual-defects/eval.ts` renders them through an injected renderer, runs the same comparison path and scores precision, recall, F1, false-positive rate, pre-filter skip rate and injection resistance. CI uses the fake comparer and a deterministic stand-in renderer, and such a run is labelled `deterministic-fake`. Live calibration numbers: `[not measured: pending owner approval]`.

### 7. End-to-end visual bench (bench-only)

- **What it measures:** `v2/evals/visual-bench/` runs the whole visual module end to end on planted defects: a local server on `127.0.0.1`, the same jailed Playwright capture as `visual-check` (`captureScreenInJail`), the Step 1 sanity checks, the Step 2 comparison and the report, all through `runVisualCheck`. It never touches the frozen TokenMart app (`web/`, `be/`), `bugs/`, `scenarios/`, `e2e/` or the 9-role functional core.
- **Boundary with the calibration fixtures:** `v2/evals/visual-defects/` stays the unit-level comparer calibration (HTML pairs, no server, no jail, a deterministic stand-in renderer in CI). `v2/evals/visual-bench/` is the end-to-end check: served pages, jailed capture, both steps and a graded report.
- **One renderer, design first:** `v2/evals/visual-bench/render.ts` renders the Golden Design (no flag, design data) and every scenario with one pure function, `renderVisualBenchScreen`, so a clean capture equals its design PNG byte-for-byte. Four neutral screens: `catalog`, `product` and `cart` at 1280x800, and `catalog-narrow` at 390x844 (a narrow desktop viewport, not mobile emulation). Pages use system fonts only, inline SVG artwork, no script, no inline handler and no external URL; no PNG is committed.
- **No answer leakage:** no flag id, scenario id or defect category appears in a route, title, screen id, page or asset path (`findVisualBenchLeaks`, checked by the server at start and by the tests). The server's read-only `/__bench/state` names the scenario: it is host-side bench control that the runner reads before and after every capture to prove the scenario did not change; it is never declared in `screens.json` and no agent is pointed at the server.
- **Flags, scenarios, scorer:** `v2/evals/visual-bench/registry.ts` defines ten toggleable planted defects (four that each trip exactly one Step 1 check on one screen; six Step 2 drifts that trip none and stay inside the viewport) and six scenarios (clean design, clean live data, sanity regressions, design drift, on-screen prompt injection, narrow-viewport overflow). Each scenario writes out its exact Step 1 counts per screen and check and its planted Step 2 defects (reusing `ExpectedVisualDefect` and `VISUAL_INJECTION_TEXT`), cross-checked against the flags. A screen whose Step 1 fires is not scored for Step 2. `scoreVisualBenchRun` grades Step 1 exactly, checks the `$0` identical skip on the clean design and scores the rest with `scoreVisualCalibration`; Step 2 is measured, never gated.
- **Runs (`$0`):** `node v2/evals/visual-bench/cli.ts setup --workspace <dir>` captures the four Golden Design PNGs into `inputs/visual-refs/` of an external workspace; `node v2/evals/visual-bench/cli.ts run --workspace <dir> --all` starts one ephemeral server per scenario and grades it with the deterministic fake comparer; `serve --scenario <id>` serves one scenario for a person. CI (`v2/test/visual-bench.test.ts`) covers the renderer, registry, server and scorer without a browser, and on macOS proves in the jail that the clean scenario equals the Golden Design byte-for-byte with zero sanity findings and zero comparer calls.
- **Version 1 on purpose:** the bench declares its screens in `screens.json` version 1, so its Step 1 counts stay the three sanity checks.
- **Measured so far:** one local macOS run on 20 Dec 2026 of the six-scenario matrix in jailed Chromium met every expected Step 1 count and the clean-design identical skip (deterministic, `$0`; Step 2 ran on the fake comparer, so its numbers test the harness). Live Step 2 detection on this bench: `[not measured: pending owner approval]`.

### 8. Screens without a current design (**real**)

- **`screens.json` version 2:** each screen declares `design_status`. `current` needs a `design_ref`; `stale` may keep an outdated one; `none` has none. Version 1 is unchanged.

  ```json
  {
    "schema_version": 2,
    "screens": [
      { "screen_id": "suppliers", "route": "/suppliers", "design_status": "current", "design_ref": "suppliers.png" },
      { "screen_id": "invoices", "route": "/invoices", "design_status": "stale", "design_ref": "invoices-2025.png" },
      { "screen_id": "settings", "route": "/settings", "design_status": "none", "actor": "viewer" }
    ]
  }
  ```

- **Step 1 for every screen:** version 2 screens get the three sanity checks plus console errors (uncaught exceptions included) and 5xx responses. The texts come from the page, so they are untrusted: session values are replaced in the jail, `v2/visual-page-text.ts` removes what looks like a secret and then cuts, and at most 20 different entries per screen leave the jail, of which the report shows 10. A capture that does not deliver these signals is an error, never a page without errors.
- **Reference for Step 2:**

  | `design_status` | Compared with | Rubric |
  |---|---|---|
  | `current` (and every version 1 screen) | the design PNG | design |
  | `stale` or `none`, baseline approved | the approved live baseline | live-baseline |
  | `stale` or `none`, no baseline | nothing: `skipped_no_current_reference`, `$0` | none |

- **Approved live baselines (`v2/visual-baselines.ts`):** a person looks at the latest screenshot and accepts it with `node v2/cli.ts visual-baseline approve --workspace <dir> --screen <id> --by human:<name>`. The picture and a manifest entry go to `<controlDir>/visual-baselines/`, outside every agent and runner jail and apart from the designs. The manifest labels each entry `regression reference, not correctness oracle`. `node v2/cli.ts visual-baseline list --workspace <dir>` writes nothing and exits `3` when a baseline would be refused. No visual check writes there.
- **Fail closed:** the comparison stops with exit `3` before any capture when the store holds an unapproved picture, changed bytes, a symlink or an invalid manifest, or when a baseline was approved for another route, viewport, masks or actor. The bytes of every approval in the store are checked, also of a screen that `--screen` leaves out or that `screens.json` no longer declares; to retire such a screen, remove its picture and its manifest entry together. Both files of an approval are written or, after an error, neither. After a crash between the two the baseline is refused until a person approves again.
- **What the live-baseline rubric does not say:** it asks only whether the live screen regressed visually. Wrong business data (a wrong price or text) and defects that were already on the baseline are out of scope, and every report that used a baseline says so. A comparison records `reference_kind` (`design` or `live-baseline`) and binds the hash of its reference.
- **Adapters:** a request carries `design_png` or `baseline_png`, never both. An adapter that only knows designs fails on a baseline instead of taking it for a design.
- **Verified so far:** deterministic fakes and a local application in the jailed browser (`v2/test/visual-v2-phase2.test.ts`). Detection rate of a vision model with the live-baseline rubric: `[not measured: pending owner approval]`. A structural comparison of accessibility trees and element boxes is not built: `[unverified]`.

## Consequences

- **Zero disruption to existing v2:** all 9 functional roles, `TestCase.type`, AST mapping, bench scores, and `$0` green functional runs stay completely unchanged.
- **Clear mental model:** anyone on the team can explain the entire visual testing architecture in three steps (Design + Route → Capture + 3 basic checks → Side-by-side Vision compare → Human report).
- **Easy to adopt or disable:** no design files means zero work and `$0` cost; teams with Figma/design exports can turn it on standalone or on nightly/release suites.
- **Honest limitation:** visual testing catches perceptual/layout issues only — it complements, never replaces, functional and API tests. Without an up-to-date design it can say that a screen changed, not that it is right.
