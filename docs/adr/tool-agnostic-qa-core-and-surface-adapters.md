# Tool-agnostic QA core and replaceable execution surface adapters

*Owner-approved 7 Dec 2026.*

## Context

The v2 pipeline has to survive a change of test tool. A company that buys this
work may run Playwright today, Cypress next year, Appium or Maestro for a mobile
app, or a plain HTTP client for an API-only product. If the QA core is written
around one tool's runner, assertion syntax and locator model, every such change
becomes a rewrite of the control plane.

The boundary below is **Phase 2 architectural work, not solved today**. v2 has a
tool-agnostic core and a Playwright-shaped execution surface. The adapter
interface is documented so the next surface has a target; it is not claimed as
implemented abstraction.

## What is already tool-agnostic: the QA Core

These are the parts that encode QA decisions rather than a test tool's API. They
live in `v2/` and are covered by deterministic tests.

- **Requirements decomposition.** Every input statement is split into exact
  `statement_parts`; each part is testable, informational or needs
  clarification. Testable parts carry atomic `rules`, and rules carry `cases`.
  The schema is versioned in `v2/schemas.ts`. The upstream role schemas there
  (watch, strategy, area cases, testability, automation area, triage, audit and
  the decision inbox) name no spec path pattern and no locator API; a case's
  optional `ui_targets[]` names an element by accessible role, name and label,
  not by a tool's call.
- **1-to-1 check items.** A case's steps contain `steps[].items[]`; each item
  has an id (`<case id>.<step>.<letter>`), `text`, `source`, and, where the
  source states a value, `expected_kind` (`literal` or `derived`) with
  `expected_value` or `derived_from`.
- **Deterministic orchestration.** `v2/orchestrator/engine.ts` owns stage order,
  retries, sharding, conditional jobs and the owner gates. It has no model in
  the control path.
- **Atomic checkpoint and resume.** `v2/orchestrator/state.ts` writes state
  atomically; a job's `inputHash` and the execution's `executionId` decide which
  jobs reopen when inputs or an execution change. A resume does not rerun
  completed shards.
- **Broker MCP tool contract.** `v2/broker/server.ts` and `v2/broker/tools.ts`
  expose typed, token-scoped tools (`spec_lint`, `spec_list`, `spec_run`,
  `aria_snapshot` and the five read-only connectors in
  `v2/broker/connectors.ts`). The token scoping, typed calls and audit log are
  independent of the surface behind a call; two input schemas are not (see
  below).
- **Mechanical gates.** `v2/orchestrator/gates.ts` checks evidence grounding,
  triage claims, strategy coverage and audit targets. `v2/orchestrator/repair.ts`
  checks repair proposals. A model output that fails a gate never becomes a
  result.
- **Owner inbox, FinOps and traceability.** `v2/inbox.ts` records every
  decision; `v2/report.ts` reports cost, security and gate lines;
  `v2/prd-analysis.ts` renders the statement-to-assertion chain for every
  statement.

The core knows about a *check item* and an *expected value*. It does not know
what `expect(...)` looks like, which locator API is fashionable, or how a runner
prints a failure.

Three places still carry the Playwright surface inside these files, and they
belong to the Phase 2 adapter extraction rather than to the core:

- the repair proposal schema, `validateRepairProposalsOutput` in
  `v2/schemas.ts`: the `spec_file` pattern `e2e/web/<name>.spec.ts` (line 1060)
  and the `locator_after` check (line 1087). It accepts the Playwright calls in
  `locatorMethods` when the caller passes them, as `validate_output` does with
  the target profile's policy (`v2/orchestrator/locator-policy.ts`); without
  that option, also through `validateBySchema`, it accepts every supported
  Playwright locator call, and the repair checks apply the policy;
- the `spec_lint` input schema in `v2/broker/tools.ts` (line 68), whose files
  must match `e2e/web/<name>.spec.ts`;
- the `aria_snapshot` input schema in `v2/broker/tools.ts` (line 84), which
  takes a hash route of the web app under test.

## Decision

Adopt one replaceable execution surface adapter per surface. The QA core stays
tool-agnostic; the adapter supplies exactly four things:

1. **Test runner.** It turns a generated spec or flow into a run record with a
   pass/fail result, an error and evidence. Today this is Playwright through
   `runner/src/cli.ts` and `v2/broker/tools.ts`.
2. **Static assertion mapper and linter.** It proves that every check item has
   an assertion carrying its id and, where the case states a value, that value.
   Today this is the TypeScript AST Playwright `expect(...)` scanner in
   `v2/orchestrator/mapping-ast.ts`, with the legacy text scanner in
   `v2/orchestrator/mapping.ts` kept as a cross-check.
3. **Surface snapshot and locator provider.** It gives the model the current
   screen and the test ids the surface exposes. Today this is the Playwright aria
   snapshot: `runAriaWorker` in `v2/broker/aria.ts` launches
   `v2/broker/aria-worker.ts`, the Playwright worker, inside the runner jail.
   The workspace fact file `app-facts/testids.json`, written by the
   initializer, supplies the design test ids.
4. **Target profile.** It names the product's statuses, source hierarchy,
   first-party versus third-party items, sign-in helpers, service-mode helpers
   and forbidden routes. Phase 0 (owner decision 21 Dec 2026) moved those
   facts behind `TargetProfile.harness.prompt_facts` in `v2/profile.ts`, with
   the built-in TokenMart facts in `v2/profiles/tokenmart.yaml` and
   byte-for-byte prompt parity tests (`v2/test/profile-tokenmart-parity.test.ts`).
   The runner, AST mapper, snapshot provider and repair proposal schemas are
   still Playwright-coupled, so the adapter boundary remains open Phase 2 work,
   not solved today.

## Trade-offs

- **Abstraction now versus demand.** A four-method adapter interface is cheap to
  describe and expensive to stabilize without a second real surface. Defining
  it too early produces leaky methods named after one tool, which are worse
  than no interface. Phase 2 starts the interface only when a second adapter is
  funded.
- **A coupled Phase 1 is a feature.** Keeping `e2e/web/` Playwright-coupled let
  the team measure one surface end to end: AST rules, aria snapshots, locator
  ranking and kill-matrix flags all assume the same tool. The upstream core
  schemas stay surface-free; the coupling sits in the adapter files, the
  target-profile boundary, the repair proposal's spec path and locator
  patterns, and the
  `spec_lint` and `aria_snapshot` input schemas listed above.
- **The mapper is the hard part.** A runner can be wrapped; an assertion
  semantics layer cannot be faked. Cypress and Playwright both have retrying
  assertions, but their ASTs, chaining and failure modes differ. A second
  adapter needs its own mapper and its own planted-defect fixtures, not a
  translation table.
- **Evidence shape must stay stable.** The core consumes a run record and an
  evidence packet, not a tool's report file. An adapter that cannot produce the
  same `RunRecord` and snapshot references is not ready, even if its tests pass.

## Migration sequence for Phase 2

1. **Freeze the core contract.** Treat `v2/schemas.ts`, the `RunRecord` and
   evidence packet shape, and the broker tool inputs/outputs as versioned
   interfaces. Add contract tests before moving code. The repair proposal's
   spec path and locator patterns and the `spec_lint` and `aria_snapshot`
   input schemas move to the adapter, not into the frozen core.
2. **Extract the target profile.** Done in Phase 0 (21 Dec 2026): the prompt
   target-app facts moved into a typed target-profile contract loaded by
   `v2/profile.ts`, with `v2/profiles/tokenmart.yaml` carrying the built-in
   TokenMart values byte-for-byte and `v2/orchestrator/gates.ts` using the
   profile's API, ticket and route patterns. The same prompt text is produced
   from the profile and the parity tests guard it; the remaining adapter
   methods are still Phase 2 work.
3. **Name the four adapter methods.** Introduce an internal interface around
   the runner, mapper, snapshot provider and target profile without adding a
   second implementation. The Playwright adapter is the only implementation and
   must pass the current suite unchanged.
4. **Add one second surface with a real demand.** Prefer an API client or a
   Cypress adapter with a small, owned fixture set. Do not build four adapters
   to prove the abstraction.
5. **Move the surface-specific tests with the adapter.** The AST rules,
   locator-rank rules, the repair proposal's locator pattern and aria
   extraction belong to the Playwright adapter. The core keeps only assertions
   about check items, evidence and decisions.

## Consequences

- Today the core is portable in its data model and control flow, but not in its
  execution. A new surface still needs code in `v2/broker/`,
  `v2/orchestrator/`, the Playwright-shaped repair proposal schema in
  `v2/schemas.ts`, and the remaining adapter extraction beyond the Phase 0
  target profile.
- The target profile moved into a documented contract in Phase 0; the runner,
  AST mapper and snapshot provider remain a documented Phase 2 boundary, so a
  reviewer can still point at the remaining coupling.
- A future adapter must keep the deterministic guarantees: id-carrying
  assertions, expected-value matching, isolated execution, evidence packets and
  the owner approval gate.
- No second adapter is claimed, and no multi-surface result is claimed.

## Revisit conditions

Start the adapter extraction when a second execution surface has a funded user
and a fixture set that can run without a model. Revisit the boundary if the core
starts to import a tool-specific type, if the mapper cannot express a surface's
assertion without a core schema change, or if moving the target profile changes
prompt output for the current Playwright surface.
