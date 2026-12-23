# V1 productization: target profile, Test Case Design Skill and model providers

*Owner-approved 21 Dec 2026; status updated 23 Dec 2026. All four decisions of
that day are implemented: the target-profile contract, the native provider
adapters, the enforced Test Case Design Skill for project runs and the
remote-target runner flag. They are verified with deterministic tests and
loopback stubs; this repository records no live model run through a native
adapter and no run against a real remote environment. "Phase 0" below is the
first step of this decision, not a phase of the
[onboarding roadmap](startup-onboarding-roadmap.md).*

## Context

The v2 QA control plane started as a single-project bench with TokenMart's
facts embedded in prompts and its execution surface coupled to Playwright. A
company adopting the pipeline needs to replace the target application's facts,
choose its own model providers and run against its own test environments
without editing the QA core. The owner approved four productization decisions
on 21 Dec 2026. Each mechanism below is labelled **real** (how the team works
at a company) or **bench-only** (exists to measure the QA team or preserve a
frozen benchmark run).

## Decision

### 1. Hybrid model-provider architecture — real

Model access becomes a replaceable adapter layer with four HTTP providers
(`anthropic`, `openai`, `gemini`, `openai-compatible`) implemented with
zero-dependency Node HTTP over `v2/broker/egress-proxy.ts`, a sandboxed tool
worker for broker calls, and the optional `opencode` adapter kept for
subscription-backed runs. No provider is mandatory; a company can use its own
approved provider or keep its subscription account. This is a **real**
productization decision.

Implemented: the four drivers and their shared client live in
`v2/adapters/native/`, the jailed tool worker in
`v2/adapters/native-tool-worker.ts`, and a profile assigns models to roles
through `mergeProfileModels` in `v2/roles.ts`. API keys stay in the
orchestrator process, a provider is reachable only at its own `base_url`, and a
native driver never runs under subscription billing: it is either `api-capped`
with a USD cap or `self-hosted`. Tests run against loopback stubs
(`v2/test/native-multi-provider.test.ts`,
`v2/test/native-provider-hardening.test.ts`). Live runs through a native
adapter: `[not measured: pending owner approval]`.

### 2. Target profile contract and TokenMart profile — real boundary, bench-only parity

Project-specific facts move out of the prompts and gates behind a strict,
fail-closed `TargetProfile` loaded by `v2/profile.ts`. Phase 0 adds:

- `v2/profile.ts`: YAML contract loader, strict validation (unknown keys,
  prototype keys, unsafe paths, embedded URL credentials, non-canonical
  allowlist hosts, enabled surfaces outside the allowlist,
  control/bidi/zero-width characters in free text, invalid or catastrophic
  regular expressions, symlinks in any path segment,
  non-regular/oversized/non-UTF-8 files refused), atomic effective-profile
  read/write helpers, a deep-frozen shared built-in profile, and
  profile-driven regex accessors.
- `v2/profiles/tokenmart.yaml`: the built-in profile that reproduces the
  frozen TokenMart bench behavior byte-for-byte, including the target-app
  facts formerly at `v2/prompts.ts` lines 66, 104, 153, 154 and 175 under
  `TargetProfile.harness.prompt_facts`, `tagged-only` intake, `^TM-\d+$`
  ticket keys, `testid-only` locators, `test_design.enforce: false` and the
  exact route pattern.
- `v2/orchestrator/gates.ts` uses the profile's API statement, ticket-key and
  bare-route patterns while defaulting to the built-in TokenMart profile when
  no profile is passed. A custom profile without a ticket key pattern, routes
  or an api document matches none of TokenMart's keys, routes or API
  statements; it never inherits them.

The replaceable profile contract is **real**. Keeping TokenMart's prompts and
gates byte-for-byte identical and verifying that with
`v2/test/profile-tokenmart-parity.test.ts` is **bench-only** measurement
integrity: a frozen benchmark run must not move when the profile refactor
lands.

### 3. Pinned Test Case Design Skill policy — real in project mode, bench-only off in frozen TokenMart

Project-mode runs enforce the pinned Test Case Design Skill
(`test_design.enforce: true`) through the role prompt/policy contract so the
method is applied without letting a model discover skills on its own. The
frozen TokenMart bench keeps it off by default
(`test_design.enforce: false`); a future TokenMart run that enables it must be
labelled `tuned` so it is never compared as an untuned baseline run. The
project-mode policy is **real**; the default-off frozen bench profile and
`tuned` labelling are **bench-only**.

Implemented: with the flag on, `v2/prompts.ts` adds the pinned skill to the
Analyst prompt and asks for Schema v3, and the area-cases gate checks the
design obligations computed in `v2/orchestrator/design-obligations.ts`
(`v2/test/test-case-design-skill.test.ts`). Known gaps for thinly documented
projects are Phase 1b of the onboarding roadmap.

### 4. Loopback and allowlisted HTTPS staging targets — real, with bench-only loopback default

The runner accepts both loopback stacks and allowlisted HTTPS staging targets
behind `--allow-remote-target`, with all traffic going through the runner's
egress proxy and host allowlist. The existing loopback-only default for the
local benchmark stack is **bench-only**; allowlisted remote staging support is
**real**.

Implemented: `v2/orchestrator/target-egress.ts` allows a non-loopback target
only with `--allow-remote-target`, only over HTTPS and only for a host that
`target.allow_hosts` names exactly. The runner stays in its loopback-only jail
and reaches that host through a proxy created for the run. Visual checks follow
the same rule. Page snapshots and visual checks of a project target can sign in
as an actor of the profile (`auth` section, Phase 1d of the
[onboarding roadmap](startup-onboarding-roadmap.md)).

### 5. Persistent non-reset environments (delta-based baselines) — real

Real staging and production-like applications do not expose `/admin/reset` or
wipe state between tests. In persistent environments, budget, balance, and
count tests that assert hard-coded absolute totals collide across repeated runs
once prior tests commit spend or records. The pinned
`v2/skills/test-case-design/skill.yaml` (`independent_oracle`) and project
`TargetProfile.harness.prompt_facts` therefore direct Analysts and automation
specs to capture pre-test baselines in setup items and assert exact deltas
(`after - before === expectedDelta`) or remaining headroom before mutating
shared monthly/department buckets. This baseline-delta practice is **real**;
calling `/admin/reset` between specs remains **bench-only**.

## Consequences

- Project facts are reviewable and testable in one YAML/JSON contract without
  a model call; unknown keys and unsafe values fail closed before a run.
- `v2/prompts.ts` and `v2/orchestrator/gates.ts` default to the built-in
  TokenMart profile, so existing callers and frozen benchmark outputs are
  unchanged and guarded by byte-for-byte parity tests.
- The provider adapters, skill enforcement and remote-target flag are
  implemented and tested at `$0`. What remains open is evidence and scope: live
  runs through a native adapter, a run against a real remote environment, and
  the execution surface adapters of
  [tool-agnostic core](tool-agnostic-qa-core-and-surface-adapters.md).
- The target profile is versioned (`version: 1`) so a later schema change is
  an explicit migration rather than a silent reinterpretation of existing
  project files.
