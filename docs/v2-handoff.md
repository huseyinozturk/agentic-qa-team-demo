# v2 roadmap handoff (single session)

From 6 Dec 2026 the owner runs the v2 work in **one session**: the builder and
the reviewer work in the same conversation. Before this date the owner pasted
messages between two sessions: Neon (the v2 builder, which hands code to
OpenCode) and Claude (the reviewer, who plans and commits). Read this file,
then `docs/roadmap-agentic-qa.md` §3 and §4, then `v2/CONTRACTS.md`.

Chat with the owner in Turkish. Repo text, code and prompts are in English.

## Roles in the session

- **Owner:** decides scope, approves every model spend and every outward
  action, never commits, never relays text between models any more.
- **Builder:** writes the code for the current roadmap day. It may hand coding
  to OpenCode (`delegate_task`, `isolation: "worktree"`), then checks the
  child's diff line by line. It never commits and never pushes.
- **Reviewer:** reviews the finished diff as if someone else wrote it, runs the
  checks below, and commits accepted work. The review is a separate pass after
  the build, not part of it.

### Review checklist (each day)

1. `./scripts/ci.sh` passes (`npm test`, `node gates/verify.mjs`,
   `node v2/contracts.ts --check`, privacy check, `bench.ts check`).
2. Read the whole diff, not only the summary. Every claim in the builder's
   report is checked against the code.
3. **Every new code path is run at least once.** Green tests prove only the
   paths they reach: write a short scratch test (in the session scratchpad,
   not the repo) for each stage the tests skip, and keep it as a real test if
   it finds a bug. Day 1 needed this: see the blocker below.
4. Generated files (`v2/CONTRACTS.md`, prompt `Read:` lines) are regenerated
   and compared, never trusted.
5. Docs (`v2/BASELINE.md`, `v2/BENCHMARK.md`) claim only what code enforces.
6. Commit: stage files by name (never `git add -A`), one commit per day,
   never push. Then update the day's Leantime ticket (below).

## State on 6 Dec 2026

- Branch `docs/roadmap-agentic-qa`. Last commit `e075058` (roadmap: role
  contracts, handoffs and evidence checked by code). Nothing is pushed.
- The 16-day plan runs 7 to 22 Dec (`docs/roadmap-agentic-qa.md` §4).
- **Day 1 is written but not committed.** Uncommitted files:
  `package.json`, `.github/workflows/ci.yml`, `scripts/ci.sh`,
  `v2/roles.yaml`, `v2/roles.ts`, `v2/prompts.ts`, `v2/cli.ts`,
  `v2/orchestrator/engine.ts`, `v2/orchestrator/state.ts`, `v2/contracts.ts`,
  `v2/CONTRACTS.md`, `v2/BASELINE.md`, `v2/BENCHMARK.md`,
  `v2/test/phase0.test.ts`, `v2/test/day1-ci-budget-contracts.test.ts`.
- Day 1 went through two review rounds. Round 1 found six issues (caps far
  below measured use, caps in a versioned file, `reads:` out of step with the
  prompts, gate names unchecked, "enforced" overclaimed, USD counted for
  subscription roles). All six are fixed and checked: caps 5M tokens per role
  (cache reads excluded) and 250 turns per job; run-level overrides in
  `<workspace>.control/budget.json` or CLI flags (outside the agent's write
  scope), recorded in `state.effectiveBudget`; USD caps count only
  `api-capped` roles; prompt `Read:` lines come from `resolveRoleReads()`; a
  test checks every `gate:` name against `v2/orchestrator/gates.ts`. v2 tests
  38/38, full `ci.sh` 473/473.

### Day 1 blocker (round 2, open)

Every run that wakes the triage drafter crashes. In `v2/orchestrator/engine.ts`
the `runJobWithGate` call for `triage-drafter` (around line 931) has no
`effectiveBudget`, so `budgetReason` throws
`TypeError: Cannot read properties of undefined (reading 'run_usd_cap')`. The
watcher call (around line 617) passes `effectiveBudget` twice, so the line was
most likely pasted into the wrong call. The other six calls are correct.

Triage wakes when a test fails, a clarification is raised or a feature is
missing, so nearly every real run hits it. The tests miss it because the only
full fake run (`baseline-clean`, all cases pass) skips triage.

Reproduce: copy the helpers of `v2/test/phase3.test.ts` (everything before the
first `test(`), then run `runPipeline` on `baseline-clean` with
`autoAcceptStrategy: true` and a `suiteExecutor` that returns one failing case
(`{ caseId: 'signin-001', ok: false }`); answer the `triage-drafter` role in
the fake adapter with `{ findings: [], drafts: [] }`.

Fixes needed before the Day 1 commit:

1. Pass `effectiveBudget` to the triage call; remove the duplicate in the
   watcher call.
2. Add a fake test with one failing case and one missing test id, so the
   triage drafter and the testability judge both run under the budget checks.
3. Add a type check to CI (`typescript` as a devDependency, `tsc --noEmit` in
   `scripts/ci.sh`; start with `v2/` if older code has type errors). Node
   strips types without checking them; `tsc` would have caught both mistakes.
   Recommended in the same round, may slip to the start of Day 2.

Notes for later days (do not block Day 1):

- `contextFiles` in `engine.ts` is still a hand-written list per call and does
  not match `reads:` (the strategist's list lacks docs and designs). The
  adapter does not use it; it only goes into the attempt archive, so the
  archive shows wrong inputs. Day 4: derive it from `resolveRoleReads()` or
  drop it.
- The auditor's area prompt shows the placeholder
  `e2e/web/<specs-from-area-mapping>` as text. Render it as "the specs named
  in `work/mapping/<area>.md`".
- `work/watch.json` and `work/testability.json` do not always exist; the old
  prompts said "(if present)" and the generated lines lost it.
- `state.effectiveBudget` is overwritten on every resume, so a report shows
  only the last caps. Keep a dated list; Day 12's report can show it.

### After the Day 1 commit

1. Leantime project 8, ticket 181 (Day 1): comment on what was done and the
   checks, then status Done.
2. Day 2 (ticket 182): `v2/THREAT-MODEL.md` and `v2/test/jail-escape.test.ts`,
   as in roadmap §4 Day 2. The capability matrix is generated from
   `roles.yaml` by the Day 1 generator.

## Leantime (project 8, "Agentic QA v2 Roadmap")

Local JSON-RPC through `~/leantime/lt` (never read that file or the token).
Space calls about 7 s apart and back off 65 s on "Too many requests".

- Milestones: 175 (Days 1 to 7), 177 (Days 8 to 16, to 22 Dec).
- Decision tickets: 176 v2 in git (Done); 178 model budget for days 11, 13,
  14 and 15 (due 16 Dec); 179 sending case content to a judge model of another
  provider (Day 13, due 18 Dec); 180 publishing the showcase (due 22 Dec).
- Day tickets: 181 to 194 are Days 1 to 14 (7 to 20 Dec), 198 is Day 15,
  199 is Day 16.
- On finishing a ticket: a comment with what was done and the result, then
  status Done (0), and new linked tickets for anything the result showed.

## Rules in force

- **Scope (owner, 5 Dec):** role boundaries, communication, handoff contracts
  and deterministic checks of delivery evidence. Deployment items
  (target.yaml, a Jira/PR write-back adapter, enterprise DLP) are out of
  scope.
- **No self-healing:** app failures go to development; test-script and
  environment fixes are proposals the owner approves one by one.
- **Real-world first:** weigh features by use in real companies (MCP valued).
- **Model calls only on days 11, 13, 14 and 15**, each within a budget the
  owner approves, under the Day 1 caps. Every other day uses fake adapters.
  Sending content to another provider needs the owner's approval.
- **The app, its documents, v1 and `gates/` stay frozen.** Do not edit
  `.claude/` or `gates/`.
- **Benchmark separation.** This session builds v2, so it never opens
  `~/qa-workspace/` (the frozen benchmark and its judge files) or
  `~/qa-v2-benchmark/results/`, and follows `~/qa-v2-benchmark/GUIDE.md`.
  Judging benchmark runs stays in a separate session that does not build v2.
  No benchmark case ids, samples or verdicts in the repo or in commits. Any
  v2 benchmark run after the roadmap changes is reported as "tuned on
  benchmark findings", never as a clean or held-out result.
- **Held-out scenarios** (`flaky-environment`, `conflicting-specs`,
  `noisy-tickets`, `change-rename-ticket`) are measured on days 14 and 15
  only and never drive a change.
- **Git:** the reviewer commits after the checks, stages by name, never
  pushes. The guard hook blocks `git tag`, `update-ref`, `reset` and `rm -f`;
  work around it, never bypass it.
- **Ids:** name a ticket, case or scenario id only with a short explanation
  or its file.
