# Agentic QA Team — Engineering Lessons Learned & Optimization Log

This document records concrete architectural bottlenecks discovered while building and running the multi-agent QA pipeline (`v2/`), the empirical measurements that revealed them, and the deterministic engineering fixes applied.

---

## 1. Monolithic Roles vs. Deterministic Orchestration + Sharded Narrow Roles

- **Problem:** Monolithic agent sessions handling full requirement sets in one context suffer from silent omissions (dropped edge cases, loosened thresholds, skipped assertions) and lose all unfinished work on rate limits or timeouts.
- **Fix:** Move control flow, test execution, artifact hashing, and structural validation into deterministic code (`v2/orchestrator/`). Split heavy reasoning stages (`analyst`, `automation-api`, `automation-web`, `auditor`) into **area-sharded map-reduce jobs** with atomic checkpoint/resume per shard and hard mechanical gates with bounded retries.
- **Result:** Any failure or subscription quota pause resumes at the exact unfinished shard with zero wasted work on completed areas.

---

## 2. Explicit Schema Contracts in Prompts (Never Leave Empty Array Examples Undocumented)

- **Problem:** An earlier auditor prompt showed `"disagreements": []` without documenting the required object fields (`id`, `severity`, `category`, `target_ref`, `reason`, `suggested_fix`) or the exact allowed enum values (`high|medium|low`, `source-fidelity|spec-fidelity|triage-consistency|coverage-gap`). Even with a retry loop, models invented plausible-looking keys (`pillar`, `case_id`, `major`, `spec_fidelity`) and failed the mechanical schema gate across multiple consecutive runs.
- **Fix:** Document every required field name, type, and exact enum list in the prompt AND include allowed enum values in mechanical gate rejection messages — **without relaxing validation rules**.
- **Takeaway:** Mechanical gates catch schema drift, but retries only converge when the contract and rejection feedback state exact enum sets.

---

## 3. Kernel-Level Sandbox Isolation (`sandbox-exec` + Per-Job `TMPDIR` + Auth-Only Isolated XDG)

- **Problem:** Prompt-level rules ("only read your workspace") are not security boundaries. Even CLI-level permission rules (`external_directory: deny`) leave host temp directories (`/private/tmp`, `$TMPDIR`) and CLI runtime directories (`~/.local/share/opencode/opencode.db`, containing prior session history and credentials) reachable by shell commands or test scripts.
- **Fix (Defense-in-Depth):**
  1. Wrap every agent CLI invocation in macOS Seatbelt (`sandbox-exec`) denying `$HOME`, repository root (except read-only `node_modules` for automation roles), control directory, `/private/tmp`, `/private/var/tmp`, `/private/var/folders`, and host `TMPDIR`.
  2. Allocate a fresh per-attempt private `TMPDIR`/`TEMP`/`TMP` directory and delete it in `finally`.
  3. Allocate a fresh per-attempt XDG directory tree (`XDG_DATA_HOME`, `XDG_STATE_HOME`, `XDG_CACHE_HOME`, `XDG_CONFIG_HOME`) under `<controlDir>/opencode-runtime/`, copy **only** SQLite schema DDL and auth/credential tables via `node:sqlite` (leaving all session/message/event/blob tables at 0 rows), resolve the CLI binary to its canonical `/Applications/...` path so even `~/.local/bin` stays closed, and delete the ephemeral XDG directory in `finally` so credentials never linger in archived control artifacts.
- **Verification:** Automated tests prove kernel `EPERM` on prior session DBs, sibling job temp dirs, `/private/tmp`, host `TMPDIR`, and all `$HOME` CLI folders, while confirming the CLI and headless Playwright Chromium still operate cleanly inside the jail.

---

## 4. Deterministic 1-to-1 Case-Item ↔ Spec-Assertion Mapping

- **Problem:** Reviewing whether 100+ test specs actually assert every subtle precondition and expectation from their cases is slow and error-prone when done purely by LLM inspection. Specs can silently omit edge checks, leave assertions in comments, or compare a tested system's output against itself.
- **Fix:**
  1. Require the analyst to decompose every step (including setup preconditions and service modes) into atomic items with canonical IDs (`<case id>.<step>.<letter>`) and valid source citations.
  2. Require automation specs to verify every item (including setup items) with a real `expect(..., '<case id>.<step>.<letter>')` assertion using independent expected values.
  3. Run a deterministic, model-free TypeScript scanner (`v2/orchestrator/mapping.ts`) that strips comments while preserving line numbers, balances `expect(...)` matcher chains and local helper wrappers, rejects any unmapped item or unknown item ID before execution, and emits structured item ↔ assertion mapping tables (`work/mapping/`).
- **Result:** Missing assertions and spoofed comment-only tags are caught deterministically at zero model cost before live execution or cross-model audit.

---

## 5. 10× Context-Window Optimization: Sharded Auditor + Compact Per-Area Mapping Tables

- **Empirical Bottleneck (Observed in a Full 7-Area Run):**
  - While `analyst`, `automation-api`, and `automation-web` were all area-sharded, `auditor` remained a single monolithic job (`sharded: none`) reading all 7 areas in one session.
  - Across **15 turns**, the auditor's context grew linearly from **2.5k → 605,619 tokens**, totaling **605k uncached input + 3.23M cache-read tokens** (`3.83M` cumulative tokens) and exhausting a 5-hour subscription window before completing a single attempt.
  - **File-Size Forensics on `work/mapping/spec-mapping.json` (`2,228 KB` / `1,639` rows / `2,212` assertions):**
    - `context[]` (6 preceding lines repeated on every adjacent assertion): **879 KB (39.5%)**
    - Pretty-print JSON indentation & repeated row metadata keys: **~1,109 KB (49.8%)**
    - Actual substance (`code`: `159.5 KB` + `item_text`: `80.6 KB`): **only 240 KB (10.8%)**
  - Meanwhile, the equivalent compact Markdown table (`spec-mapping.md`) was **467 KB** (~5× smaller), and **per-area Markdown tables** were only **13–60 KB** per shard!
  - Additionally, the auditor read `work/cases/*.json` (18 reads) AND `work/mapping/` (12 reads), duplicating every item text and source into context twice.
- **Fix (`v2c` Optimization):**
  1. **Area-shard the auditor (`sharded: area`):** run one `auditor:<area>` job per business area (each reading only its own compact `work/mapping/<area>.md` ≈ **40–90 KB** plus targeted spec/doc lookups as needed) and one small conditional `auditor:triage` job (reading only `work/triage.json` + `work/evidence/`).
  2. **Deterministic merge:** merge all `work/audit/<area>.json` (+ `triage.json`) shard outputs into the canonical `work/audit.json` in code at zero model cost, preserving full downstream compatibility.
  3. **Targeted spec access:** keep `e2e/web/` read-only accessible to `auditor` so it starts from the compact mapping table and opens specific spec/helper files only when checking expected-value provenance or setup fidelity.
- **Expected Impact:** Peak auditor context drops from **~605k tokens** to **~40k–80k tokens per shard** (~10× reduction), avoiding long-context pricing cliffs, eliminating redundant cache-read burn, and adding per-area checkpoint/resume resilience to the audit stage.

---

## 6. Realistic Per-Call Timeouts vs. Blind Retries

- **Problem:** A 600-second CLI timeout cut off large complex automation areas that legitimately needed 450–560 seconds, triggering full restarts that burned 20–40 minutes per run without fixing anything.
- **Fix:** Raise the configurable OpenCode timeout to **900 seconds** (`opencode_timeout_seconds: 900` in `v2/roles.yaml`) while keeping `max_retries` unchanged.
- **Result:** Complex automation shards that previously timed out twice at 600s completed cleanly on attempt 1.
