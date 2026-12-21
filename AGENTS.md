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
- Write all repository code, docs, decision records, prompts, and commit messages in **English**.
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

## 5. Decision Records (project-based, not model-based)
- Owner decisions are recorded in this repository, so every model and agent working here shares them. Never keep a decision only in one model's private memory; write it to the relevant repo doc (`docs/real-world-adoption.md` for real-world use and CI/CD, or a `docs/adr/<slug>.md`).
- Label every mechanism as **bench-only** (exists to measure the QA team) or **real** (how the team works at a company).
