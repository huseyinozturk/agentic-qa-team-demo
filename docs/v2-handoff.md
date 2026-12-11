# v2 roadmap handoff (single session)

From 6 Dec 2026 the owner runs the v2 work in **one session**: the builder and
the reviewer work in the same conversation. Before this date the owner pasted
messages between two sessions: Neon (the v2 builder, which hands code to
OpenCode) and Claude (the reviewer, who plans and commits). Read this file,
then `docs/roadmap-agentic-qa.md` §3 and §4, then `v2/CONTRACTS.md`.

Chat with the owner in Turkish. Repo text, code and prompts are in English.

## Session of 10 Dec 2026: real-world adoption review

A side topic, not a roadmap day. Read this section first if you continue it.
The "State on 7 Dec 2026" section below is older; the current roadmap state is
in `v2/BASELINE.md` and `git log`.

What happened:
- Carbon (read-only) wrote a CTO-style list of 39 questions on fitting the QA
  team into a company's CI/CD process (triggers, suites, gates, human
  decisions, cost, test data, security, rollout), with a top 10 for a first
  pilot. The list itself is not in the repo; its substance and the owner's
  answers are.
- The owner answered the top 10 and the follow-ups. The decisions, the
  bench-only vs real table and the gaps in the current code are in
  `docs/real-world-adoption.md`.
- `AGENTS.md` §5 (new): owner decisions are recorded in the repo, never only
  in one model's private memory, and every mechanism is labelled bench-only or
  real. Claude's private memory notes for these decisions were removed.

Uncommitted:
- This session's work: `AGENTS.md` (modified), `docs/real-world-adoption.md`
  (new) and this section of `docs/v2-handoff.md`.
- Not this session's work, never stage it: `docs/visual/index.html`
  (modified), the untracked `docs/*.html` files, `docs/visual/deep-dive.html`
  and `docs/v2-interview-guide*.md`.

Why it is not committed: `./scripts/privacy-check.sh` passed, but
`./scripts/ci.sh` exited 1. Four tests failed because a long-running
`node be/server.ts` held port 4010; these tests need 4010, 4021 to 4023 and 5173
free. The four: the old checkout with no shipping service, one run at a time,
a busy shared port exits 3, and cleanup on a forced failure. A docs-only change
cannot affect them.

Next steps:
1. `lsof -nP -iTCP:4010 -sTCP:LISTEN`. If `be/server.ts` still holds the port,
   ask the owner before stopping it; it may be theirs.
2. Rerun `./scripts/ci.sh` until it exits 0.
3. Commit only `AGENTS.md`, `docs/real-world-adoption.md` and
   `docs/v2-handoff.md` in one commit. Never push.
4. Leantime project 8: one Done ticket for the decision record, with a short
   comment.

Open questions for the owner (asked, not answered yet):
- Open Leantime tickets for the gaps in `docs/real-world-adoption.md` §3?
- Move the older rules that live only in Claude's private memory into the
  repo (for example the test-type rules, "the engineer automates every ready
  case" and the plan-limit rounds), as `AGENTS.md` §5 now asks?

Deferred by the owner, do not reopen unless the owner does: cost (no figure is
promised; whether to mention cost at all is open) and the AI-model usage policy
(flexible per project and company).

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
   it finds a bug. Day 1 needed this: round 2 found a crash in the triage
   stage, which no test reached (fixed in `cc0f404`).
4. Generated files (`v2/CONTRACTS.md`, prompt `Read:` lines) are regenerated
   and compared, never trusted.
5. Docs (`v2/BASELINE.md`, `v2/BENCHMARK.md`) claim only what code enforces.
6. Commit: stage files by name (never `git add -A`), one commit per day,
   never push. Then update the day's Leantime ticket (below).

## State on 7 Dec 2026

- Branch `docs/roadmap-agentic-qa`. Nothing is pushed.
- The 16-day plan runs 7 to 22 Dec (`docs/roadmap-agentic-qa.md` §4).
- **Day 1 is committed** as `cc0f404` (CI, billing per role, budget caps,
  generated role contracts). Leantime ticket 181 (Day 1) is Done. The round 2
  blocker is fixed in that commit: the triage drafter's call passes
  `effectiveBudget`, a fake run with one failing case and one missing test id
  runs the triage drafter and the testability judge under the budget checks,
  and `scripts/ci.sh` starts with `tsc --noEmit` on `v2/` (`typescript` is a
  pinned devDependency).
- **The roadmap was revised on 7 Dec** (see the roadmap's header) from two
  reviews:
  - Agent Skills. *Owner decision:* keep context pinned by the orchestrator
    (`reads:`), deny skill discovery, and leave the four lines of
    `v2/prompts.ts` that carry this app's facts (56, 90, 138, 160) for
    Phase 2 (roadmap §8, decision 5).
  - A review of the whole plan by a second reviewer model (Carbon). Its
    findings changed Days 2, 3, 4, 7, 10 and 16 and the contracts in §5.1
    and §5.2.
- **Day 2 (ticket 182) is next.** Scope, from roadmap §4 Day 2:
  1. Settle `scripts/privacy-check.sh` first. It rejects `ADR` plus a number,
     `D` plus two digits, and URLs whose host is not on its allowlist (none
     of the hosts the threat model would cite). Pick the convention before
     writing the threat model.
  2. `v2/THREAT-MODEL.md`, with the capability matrix generated from
     `roles.yaml` and a skill-discovery row (control: `skill: 'deny'`).
  3. A test that every role's generated OpenCode permission config sets
     `skill`, `task` and `webfetch` to `'deny'` (true today, `v2/roles.ts:380`).
  4. Correct the header comment of `v2/prompts.ts` (lines 1–3) so it names
     the four target-app lines as Phase 2 work.
  5. `v2/test/jail-escape.test.ts`, escape attempts (a) to (d).

Notes for later days (each is in the roadmap's day now, except the last two):

- `contextFiles` in `engine.ts` is still a hand-written list per call and does
  not match `reads:` (the strategist's list lacks docs and designs). The
  adapter does not use it; it only goes into the attempt archive, so the
  archive shows wrong inputs. Day 4: derive it from `resolveRoleReads()` or
  drop it.
- The auditor's area placeholder `e2e/web/<specs-from-area-mapping>`
  (`v2/roles.yaml:155`): roadmap Day 4.
- The fixed `/product/p-1003` in `defaultPageTextCollector`
  (`v2/orchestrator/engine.ts:127`): roadmap Day 3.
- Credential rows copied to every job (`v2/adapters/opencode-home.ts:37`):
  roadmap Day 4.
- `work/watch.json` and `work/testability.json` do not always exist; the old
  prompts said "(if present)" and the generated lines lost it.
- `state.effectiveBudget` is overwritten on every resume, so a report shows
  only the last caps. Keep a dated list; Day 12's report can show it.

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
