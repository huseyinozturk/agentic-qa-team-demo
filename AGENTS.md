# Project Rules & Session Bootstrap

Keep every new session lean. Do not scan or bulk-read docs up front.

## 1. Minimum Startup Context (read only these first)
- `v2/BASELINE.md` — current deterministic state, closed gaps, and open live-run / Phase 2 items.
- `v2/roles.yaml` — all 9 roles, models, billing, caps, `reads:`, `writes:`, and `mcp_tools:`.
- `git log --oneline -n 5 && git status -s` — current local commit and working tree.

Load heavier docs **only on demand**:
- Live runs / held-out / evaluation reports: `v2/EVAL-PROTOCOL.md`, `v2/SCORECARD.md` and `docs/eval-report-2026-12.md`.
- Security / sandbox / broker / connectors: `v2/THREAT-MODEL.md`, `v2/CONNECTORS.md`.
- Architecture: `docs/architecture-v2.md` and only the specific `docs/adr/*.md` file needed.
- Real-world use / CI/CD / bench-only vs real: `docs/real-world-adoption.md`.

## 2. Language & Output
- Chat with the owner in **Turkish**.
- In Turkish chat, **keep standard software/QA technical terms in English** — never awkwardly Turkify them (use `stack`, `environment`, `build`/`bundle`, `spec`, `bug kill`, `kill-matrix`, `pipeline`, `gate`, `flaky`, `staging`, `branch`, `commit`, `prompt`, etc. — not "yığın", "ortam", "derleme", "betik", "kapı", "tespit").
- Write all repository code, docs, decision records, prompts, and commit messages in **English**.
- **One exception (Owner decision 2026-12-30):** `docs/test-cases/` is the owner-readable **Turkish** test catalog (standard software/QA terms stay in English). It is generated from `scripts/test-tiers.json`, so only the catalog strings in that manifest are Turkish too; field names, code, comments and every other repository doc stay English.
- **Plain-language reporting to the owner (Owner decision 2026-12-28):** Lead with clear decisions, real-world product impact, and what improved vs regressed in simple, low-jargon Turkish (still keeping standard software/QA terms in English). Put internal file/module names, raw counters, and low-level plumbing only when asked or in a brief footnote.
- When asked to publish a standalone HTML visual outside chat, use `node ~/artifacts/publish.mjs <file.html>` (supports `--lock`, `--unlisted`, `lock`, `unlock`, `list`).

## 3. Multi-Model Engineering Workflow (for non-trivial changes)
1. **Implementation:** DeepSeek V4.1 Flash (`opencode` / `opencode-go/deepseek-v4.1-flash`, `variant: "max"`) — leaves changes uncommitted.
2. **Stage 1 Review & Fix:** Opus (`claudeAgent` / `claude-opus-5-5`, `effort: "xhigh"`) — reviews diff, fixes real defects, adds tests, runs `./scripts/ci.sh`, leaves uncommitted.
3. **Stage 2 Independent Read-Only Review:** Carbon (`antigravity` / `gemini-4-carbon`, `thought_level: "high"`) — read-only adversarial audit (`MUST-FIX` / `SHOULD-FIX` / `DEFER`).
4. **Stage 3/4 Consensus & Local Commit:** Verify and apply agreed findings, confirm `./scripts/ci.sh` exits `0` (`0 fail`, `0 todo`), stage only explicit file paths, commit locally, and update Leantime Project 8. Fix small surgical findings directly without extra delegates.

## 4. Hard Guardrails
- **No unapproved push or spend:** Never run `git push` and never trigger live paid LLM runs (`$0` default) without explicit owner approval (`#178` budget, `#179` external judge).
- **Never fabricate live measurements:** Keep bracketed placeholders until measured in real runs.
- **Forbidden reads:** Never open `~/qa-workspace/`, `~/qa-v2-benchmark/results/`, `scenarios/*/expected.yaml`, `answer-key/`, `~/.local/share/opencode/opencode.db`, or read the `~/leantime/lt` script (executing `~/leantime/lt` for Project 8 is allowed; space RPC calls at least 8 seconds apart).
- **Frozen / protected paths:** Never edit `.claude/`, `bugs/`, `scenarios/`, `be/`, `web/`, `integrations/`, `e2e/`, or pre-existing untracked local docs (`docs/*.html`, `docs/v2-interview-guide.md`). Owner-approved exception (2026-12-21): `v2/prompts.ts` lines 2–7 and target-app lines 66/104/153/175 moved into `v2/profiles/tokenmart.yaml` behind `TargetProfile.harness.prompt_facts`, guarded by byte-for-byte parity tests (`v2/test/profile-tokenmart-parity.test.ts`); all other frozen paths stay intact.
- **Privacy check:** Every edit must pass `./scripts/privacy-check.sh` (no home-dir usernames, no numbered decision-record tags, no two-digit delta codes, no unallowlisted URLs or secrets).

## 5. Decision Records & Living Wiki (project-based, not model-based)
- Owner decisions are recorded in this repository, so every model and agent working here shares them. Never keep a decision only in one model's private memory; write it to the relevant repo doc (`docs/real-world-adoption.md` for real-world use and CI/CD, or a `docs/adr/<slug>.md`).
- Label every mechanism as **bench-only** (exists to measure the QA team) or **real** (how the team works at a company).
- **Living Wiki sync (`~/vibing/entologiq-wiki`):** Whenever features, architectural gates, CLI commands, or `v2/roles.yaml` contracts change, update `~/vibing/entologiq-wiki` per `internal/living-wiki-rules.md` (`internal/` always; `public/` EN+TR only for real shipped capabilities — never bench-only or private notes) and run `npm run verify` there (run `npm run deploy*` only with explicit owner approval).

## 6. Product Positioning (Entologiq — Surface-Agnostic QA)
- **Never frame Entologiq as a "Web & API test tool."** Entologiq is a **surface-agnostic autonomous QA methodology and verification platform** centered on deterministic gates, 1-to-1 requirement traceability, isolated execution, and independent cross-family auditing.
- **Surfaces are pluggable targets, not the product identity:** Web, API, mobile, desktop, CLI, or future targets plug in via surface adapters and target profiles. Although the current reference implementation defines `automation-api` and `automation-web` in `v2/roles.yaml`, **all external-facing copy, decks, videos, and architecture summaries must never label permanent roles as "Automation-API" / "Automation-Web" or describe the platform as "any web or API app."**
- Present the automation layer by **discipline and extensibility** (e.g., `Testability Judge`, `Automation Engineer`, and pluggable `Surface Adapters` for Web, API, Mobile, and beyond) so the testing methodology and reliability architecture stay front and center.
- **General-market product discipline (never overfit to bench targets — Owner decision 2026-12-27):** TokenMart and ClearLedger are **reference/bench targets only**, never the product boundary. Always design core architecture (orchestration, context budgets, surface discovery, verification, repair, and reporting) as a commercial product for arbitrary real-world customer applications — diverse frameworks, auth/routing patterns, shared staging targets without reset hooks, and both small-context (32k–128k) and large-context models. Never bend core architecture to fit TokenMart or ClearLedger quirks; isolate benchmark-specific parity behind target profiles and explicit **bench-only** adapters.

## 7. Non-Regression & Pre-Development Discipline (Owner decision 2026-12-28)
- **Stress-test before coding:** Before implementing any non-trivial architecture or behavior change, align with the owner (and multi-model consensus when applicable) on: (1) what could regress from the current baseline (bug kill %, clean stability %, false positives, cost/runtime), and (2) how the change improves Entologiq on real-world customer apps beyond benchmark scores.
- **Honest denominators:** Always count `unverified`, skipped, or held-back cases as failures in stability and coverage denominators; never exclude them to inflate a metric.
- **Small-slice proof before full runs:** Never jump straight into a full multi-hour run. Pass a `$0` deterministic gate (**Gate 0:** real-failure diagnostics + cheating-patch refusal corpus + full CI) and a small representative live slice (**Gate 1:** tuning areas + a **sealed held-out area** + **intentional-bug self-healing check** + per-area non-regression floor) before any full run. If the sealed area regresses, stop and pick a new sealed area — never tune on it.
- **Real-world capability over bench tuning:** Every core change must solve a general customer problem (existing customer docs/OpenAPI, diverse HTTP clients, resetless shared staging, small-context models, strict anti-self-healing). Keep benchmark harnesses strictly outside core `v2/` and labeled **bench-only**.
