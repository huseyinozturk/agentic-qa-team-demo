# Orchestrator-pinned context instead of model-discovered Agent Skills

## Context

A model that can discover instruction files on disk chooses part of its own
context. That is useful for a general coding assistant. For a QA pipeline it is
a control problem: a role can load a skill the orchestrator did not select, and
the role's declared `reads:` no longer describes what the model actually saw.

The v1 team measured this on Claude Code 2.1.330 on 2026-11-25
(`docs/skills-plan.md`). The runs were small Haiku trials, but they settled the
behaviour questions this decision depends on:

- The allow list in a v1 role's Claude Code permission file did not restrict
  `Skill`: in `dontAsk` mode a skill still ran when the skill tool was not on
  that allow list.
- Claude Code's built-in skills stayed visible in the model's list when one was
  blocked individually with `deny: ["Skill(<name>)"]`. The denial stopped the
  call and logged it; it did not remove the name from the list.
- `skills:` preloading in an agent definition did not work in `--agent`
  sessions, with the flag on or off.
- In the 2026-11-26 comparison runs, before any move, the same environment
  information still lived in `e2e/web/README.md` and the `support.ts` comments,
  and no role called the skill: a model that may choose its context chose to
  skip it. After those runs the owner moved the environment information into
  the skill only.

A second source of context is the model's own tool use. In the v2 pipeline a
role may ask a broker tool for a source document, but it may not decide which
files it starts from. The owner decision of 7 December (`docs/roadmap-agentic-qa.md`
section 8, decision 5) keeps that rule: no role discovers skills by itself.

## Decision

The orchestrator is the only component that pins a role's context. It does so
in three layers, and all three are enforced outside the model:

1. **Manifest reads.** Each role's `reads:` list in `v2/roles.yaml` is the
   contract. For example, both automation roles and `triage-drafter` read
   `inputs/env-capabilities.json`; none of them has to remember an environment
   skill. The prompt is rendered from the same list, so the prompt and the
   permission config cannot drift.
2. **Kernel read scopes.** The job's jail gets only the role's declared
   workspace paths (`v2/adapters/sandbox.ts` on macOS, the bwrap and container
   backends in `v2/adapters/sandbox-backend.ts`). A sharded job gets its own
   area scope: for an auditor shard, `resolveShardReadScope` (`v2/roles.ts`)
   grants the specs named by its mapping table plus the helpers those specs
   import, and nothing from another area. The audit gate's
   `auditorAreaWebFiles` resolves the same files from the same helpers.
3. **OpenCode permissions.** `buildOpenCodePermissions` in `v2/roles.ts`
   generates `skill: 'deny'`, `task: 'deny'` and `webfetch: 'deny'` for every
   role, beside `bash: 'deny'`. `v2/test/jail-escape.test.ts` asserts the
   permission for every role; `v2/test/phase0.test.ts` covers the same
   generator and its area-scoped read rules.

This is deliberately narrower than an Agent Skills design. A new capability
does not appear because a model found a file; it appears because the owner adds
a path to `reads:` and a gate that checks the result.

## The sharded auditor as deterministic progressive disclosure

The auditor is the largest context consumer, so its shard is the clearest
example of pinned context. Code selects the shard's inputs before the model
starts:

- the area's compact Markdown mapping table, `work/mapping/<area>.md`, measured
  at 13–60 KB per area in the full seven-area run recorded in
  `v2/LESSONS-LEARNED.md` section 5;
- that area's cases, the source documents and designs,
  `inputs/environment.json`, the testability output and `e2e/web/support.ts`
  (the `area` reads of `auditor` in `v2/roles.yaml`);
- the specs named by that mapping table, plus the helpers they import, through
  `resolveShardReadScope` in `v2/roles.ts`.

The alternative was the monolithic `work/mapping/spec-mapping.json`, measured
at 2,228 KB in the same run. The same section records the monolithic auditor
growing from 2.5k to 605,619 tokens over 15 turns. The compact table is not a
claim that the audit is solved: the measured per-shard peak token count is
`[measured in consolidated live run]`. No multiplier is claimed until that
measurement exists.

## Open Phase 2 work: the four target-app lines

The file header of `v2/prompts.ts` names four lines that carry this app's facts.
They are quoted here exactly as the header states them (lines 2–7):

```ts
// Four lines carry this app's facts as Phase 2 target-profile work (owner decision
// 7 Dec, roadmap section 8): tracker ticket statuses (line 66 / buildStrategistPrompt);
// first-party and third-party items (line 104 / buildAnalystPrompt); apiSignIn and
// apiCall from e2e/web/support.ts (line 153 / buildAutomationPrompt);
// withPaymentMode("none"), withShippingMode("none"), withSellersMode("none"), and
// /admin/ routes (line 175 / buildAutomationPrompt). Those four target-app lines remain unchanged.
```

| Line | Builder | Target-app fact that still lives in the prompt | Status |
| ---: | --- | --- | --- |
| 66 | `buildStrategistPrompt` | tracker ticket statuses (`active-sprint`, `ready-for-test`, `QA-failed`, `ready-to-release`) | open Phase 2 work, not solved |
| 104 | `buildAnalystPrompt` | first-party versus third-party items | open Phase 2 work, not solved |
| 153 | `buildAutomationPrompt` | `apiSignIn` and `apiCall` from `e2e/web/support.ts` | open Phase 2 work, not solved |
| 175 | `buildAutomationPrompt` | `withPaymentMode("none")`, `withShippingMode("none")`, `withSellersMode("none")`, and `/admin/` routes | open Phase 2 work, not solved |

Moving these four lines into a target profile is Phase 2 work. The profile
belongs in the replaceable execution surface adapter, not in the QA core; see
`docs/adr/tool-agnostic-qa-core-and-surface-adapters.md`. Keeping the lines in
`v2/prompts.ts` today is honest: a reader can see exactly which app facts the
current Playwright surface still supplies.

## Consequences

- A role's context is reviewable in one place (`v2/roles.yaml`) and testable
  without a model call. The permission and jail tests fail if a role gains
  skill discovery, task delegation or web fetch.
- New app facts cost an owner edit and a test update, not a model's judgement
  about which file to open. That is slower for a new project and safer for a
  measured one.
- The four target-app lines remain a known coupling to this app. The ADR does
  not hide that coupling or call it solved.
- The auditor's exact per-shard token peak is still unmeasured; the architecture
  claim rests on the pinned file selection, not on a measured reduction.

## Revisit conditions

Reconsider model-discovered context only if the runtime can show, with a test,
that a role cannot load an instruction file outside its pinned `reads:`, that a
built-in skill cannot be listed when it is denied, and that the same rule holds
on every supported sandbox backend. A future Agent Skills design must also keep
the audit shard's read scope smaller than the full workspace; otherwise it gives
back the context and isolation gains this decision depends on.
