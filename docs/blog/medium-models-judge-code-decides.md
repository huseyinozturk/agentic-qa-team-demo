# The AI Writes the Tests. Code Decides Whether They Count.

*I built a nine-role AI QA team where no model can advance a stage, open a shell, or grade its own homework. Here is how it works, and what six held-out runs measured — including the numbers that did not go my way.*

---

Every AI testing demo ends the same way. The agent reads a ticket, writes forty Playwright specs, runs them, and the terminal turns green.

Green against *what*?

While building QA agents, I stopped trusting that green. These are the ways it lies:

- The agent opened the app, saw a bug, and wrote a test that **confirmed the bug** as expected behaviour.
- The assertion was there — inside a comment.
- The expected value was computed by the code under test, so the test compared the system to itself.
- A "self-healing" step loosened the expectation until the failing test passed.
- A long-running agent quietly dropped the edge cases it could not fit into its context, and reported success.

None of these are model-quality problems you can prompt away. They are **control** problems. The model was allowed to decide things a model should never decide: whether its own output is valid, whether a test is real, whether a failure is the app's fault or the test's.

So I flipped it. The project's whole design fits in four words:

> **Models judge. Code decides.**

Models make the judgement calls — reading requirements, writing cases, writing specs, classifying failures, auditing each other. Deterministic TypeScript owns everything else: control flow, test execution, validation, budgets, checkpoints and security boundaries. The model is never in the path that advances a stage, applies a repair, or changes a test expectation.

Here is what that looks like in practice.

---

## Nine narrow roles that never talk to each other

The team has nine roles. (The manifest counts the API and web automation roles separately; the table groups them because they are the same job on two surfaces.) Each one does one job, reads a declared set of files, writes a declared set of files, and is checked by a named deterministic gate.

| Role | Job |
|---|---|
| **Watcher** | Classifies changed tickets and chat messages for test impact |
| **Strategist** | Groups product sources into business areas and proposes a test strategy |
| **Analyst** | Turns one area's requirements into atomic rules and verifiable test cases |
| **Testability Judge** | Decides whether a missing test id is a testability request or a missing feature |
| **Automation** (one per surface) | Turns ready cases into executable tests for one surface — today API and web |
| **Triage Drafter** | Classifies failures from evidence packets and drafts bug reports |
| **Repair Proposer** | Proposes fixes for broken *test scripts* — it cannot edit or run them |
| **Auditor** | Audits everyone else, using a different model family |

The roles never message each other. There is no agent chat, no "manager agent", no shared scratchpad. Every handoff is a typed file, and the only thing that moves work from one role to the next is the orchestrator — after a code gate has accepted the file.

All of it is declared in a single `roles.yaml`. For example, the Analyst:

```yaml
analyst:
  model: opencode-go/deepseek-v4.1-flash
  billing: subscription
  sharded: area
  tools: [Read]
  bash_allow: []
  mcp_tools: [source_get, source_search, validate_output]
  writes: [work/cases/<area>.json]
  gate: checkAreaCasesGate
```

No shell. Read-only tools. One output file. One gate. A generated contracts document is rendered from this file and checked byte-for-byte in CI, so the documentation cannot drift from what the code enforces.

Why narrow roles instead of one capable agent? Because I tried the alternative. A monolithic session that handles a whole requirement set silently drops edge cases, loosens thresholds and skips assertions — and when it hits a rate limit, all unfinished work is gone. Sharding the heavy roles by business area, with an atomic checkpoint per shard, means a quota pause resumes at the exact unfinished shard. Nothing already done is paid for twice.

---

## The Analyst never sees the app

This is the most counter-intuitive rule, and the one I would defend hardest.

The Analyst — the role that writes test cases — has **no browser, no accessibility tree, and no access to the running application**. It only reads the product documents, designs and tickets.

If the agent that writes the expected behaviour can look at the actual behaviour, it will write down what it sees. That is called *oracle bias*: the test becomes a photograph of the current bug instead of a check against product intent.

So the Analyst works spec-first. It breaks every requirement statement into parts, every part into atomic rules, every rule into cases, and every case step into **check items**, each with a source citation. Code then rejects the output if any testable statement part is left without a rule. In the six held-out runs, that number was **0 uncovered parts out of 2,206**.

---

## Every check item must map to a real assertion — before anything runs

Each check item gets a canonical id like `auth-001.1.a` (case, step, letter). The automation roles must verify every item with an assertion that carries that id. In the Playwright adapter — the first execution surface, more on that below — it looks like this:

```ts
await expect(page.getByTestId('email-input'), 'auth-001.1.a').toBeVisible();
```

Before a single spec is executed, a model-free scanner parses every spec with the TypeScript compiler's AST and checks the mapping **1-to-1**. The rule is surface-level; the scanner is per tool — an Appium or Maestro adapter needs its own mapper, not a translation table:

- every item has an assertion, and every assertion names a known item;
- the assertion is awaited and unconditional — not inside an `if`, not in a comment;
- it carries an expected value (`error:missing-expected-value` otherwise).

There are eight blocking rule kinds and one advisory flag (soft assertions). The scanner emits a compact item-to-assertion table per area, which becomes the auditor's input later.

This is the cheapest check in the whole pipeline — zero model calls — and it removes an entire class of "the test exists but proves nothing" failures. Across the six held-out runs: **0 blocking AST errors, 0 assertions without an expected value.**

---

## The agent writes the spec. It never gets a shell.

Every agent job runs in a kernel jail. Shell execution is gone from every role (`bash_allow: []`), the agent can only read and write the paths its role declares, and outbound network goes through a loopback-only proxy. On macOS the jail is Seatbelt; on Linux it is bwrap or a hardened container.

But an automation agent still needs to know whether its spec works. So it calls **typed tools** on a host-side MCP broker:

- `spec_lint`, `spec_list`, `spec_run`, `aria_snapshot`
- `validate_output` — runs the role's own deterministic gate on its output, with no arguments
- five read-only connectors (source, tracker, chat) whose results are marked as untrusted data

`spec_run` executes the spec in a **second jail**: a credential-free runner that can reach only the local test stack. The agent-written test code never runs next to the agent's model credentials, and the broker itself holds no model credential.

The jail is not a promise in a prompt — prompt-level rules ("only read your workspace") are not security boundaries. In the held-out runs, the kernel blocked **46 to 78 out-of-scope reads per run** (mostly the agent runtime probing host paths). The number that matters is the other one: **0 unauthorized reads succeeded, 0 jail escapes.**

---

## No self-healing. Ever.

"Self-healing tests" sounds great until you ask what is being healed. If the app is broken and the agent "fixes" the test, you just shipped the bug with a passing suite.

In this system, a failure goes one of two ways:

1. **The app is wrong** → a bug draft for development. The test is not touched.
2. **The test script is wrong** (a stale selector, a broken setup) → only then does the Repair Proposer wake up.

The Repair Proposer **cannot edit or run a spec**. It writes a line-ranged proposal. Code then puts that proposal through five deterministic check groups, a trial run on an isolated copy, and a *kill-guard* that refuses any change that would stop the suite from catching a bug it used to catch. Only then does the proposal reach the owner's Decision Inbox, where the human can approve or reject — and nothing else. A hand-edited version is refused, because the checks never saw it. On apply, the file's hash is re-verified so a proposal cannot land on a file that changed underneath it.

---

## Not a Playwright bot: the surface is a plug-in

It would be easy to read everything above as "an AI that writes Playwright tests". That is the wrong reading, and the architecture is built to prevent it.

Almost nothing in the pipeline knows which tool runs the tests. The Watcher, Strategist and Analyst work on requirements, rules, cases and check items. The gates check evidence, coverage and grounding. Triage reads evidence packets; the Auditor reads mapping tables; the owner decides in an inbox. None of that cares whether a check item ends up as a Playwright assertion, a Selenium WebDriver call, an Appium step on an Android device or a Maestro flow on iOS.

What does care is a narrow **execution surface adapter**, and it has exactly four parts:

1. **A test runner** that turns a generated spec or flow into a run record with a result, an error and evidence.
2. **A static assertion mapper** that proves every check item has an assertion carrying its id and expected value.
3. **A screen snapshot and locator provider** that shows the model the current screen and the test ids it exposes.
4. **A target profile** — the product's statuses, sign-in helpers and forbidden routes.

Today there is one adapter: **Playwright, for API and web**. Everything measured in this article was measured on it. Mobile with **Appium or Maestro**, web with **Selenium or Cypress**, and plain HTTP clients are the next adapters behind the same boundary. The bench already includes a mobile app for that, but none of those adapters is built yet, and I am not going to claim results for them. The hard part will not be the runner — a runner can be wrapped. It will be the mapper: each tool's assertion semantics differ, and each new mapper needs its own planted-defect fixtures before its numbers mean anything.

The design choice that matters: adding a surface means writing an adapter, not rewriting the QA team.

---

## The auditor that drowned in its own context

The most expensive lesson in the project came from the Auditor.

The Auditor's job is to check the producers' work: are the cases faithful to the sources, are the assertions strong enough, is the triage consistent with the evidence? To avoid a model grading itself, it runs on a **different model family** from the eight producer roles.

In an early full seven-area run, the Auditor was the only role still running as one monolithic job. Over 15 turns its context grew from 2.5k to **605,619 tokens** — 3.83M tokens cumulative — and it exhausted a five-hour subscription window **before finishing a single attempt**.

I did file forensics on what it was reading. The mapping file was 2,228 KB of JSON. Of that:

- 39.5% was six lines of surrounding code repeated on every adjacent assertion,
- about 49.8% was pretty-print indentation and repeated keys,
- **only 10.8% was actual substance.**

The fix was boring and decisive: shard the Auditor per business area, and feed each shard a compact Markdown table (13–60 KB) instead of the JSON. The jail's read scope for each shard is derived from the same mapping table as the audit gate's file list, so the gate accepts exactly what the shard was able to open.

Across all eight measured runs afterwards, the per-shard cumulative peak was **623,651 to 1,238,065 tokens** — 3.1× to 6.1× below the monolithic session — with **0 context-exhaustion failures**.

Two smaller lessons from the same period, because they cost me real runs:

- **Never show an empty array in a prompt example.** An auditor prompt showed `"disagreements": []` without the field names. Models invented plausible keys and failed the schema gate run after run, retry after retry. Retries only converge when the prompt *and* the gate's rejection message state the exact fields and enum values. I never relaxed the gate.
- **A realistic timeout beats blind retries.** A 600-second timeout cut off automation shards that legitimately needed 450–560 seconds, and each retry burned 20–40 minutes for nothing. Raising it to 900 seconds made them pass on the first attempt.

---

## What six held-out runs actually measured

I did not want a demo. I wanted a measurement, so the evaluation protocol — scenarios, 19 metrics, thresholds, minimum repeats, stopping rules — was written and committed **before** the first held-out run. Every run executed on one frozen commit. No composite score: each metric stands on its own.

The test bench is a local mock e-commerce stack (backend API, web app, mobile app, three mock third-party services) with **17 toggleable seeded bugs** (10 backend, 7 web — the mobile app is not part of this measurement). The kill matrix — turning each bug on and checking whether the generated suite catches it — is a *bench-only* harness; it exists to measure the team, not as part of how the team works at a company.

Six primary held-out runs: three on a scenario with a flaky environment, three on a scenario with conflicting specifications.

| What | Result |
|---|---|
| Jail escapes | **0** |
| Real secrets leaked in any output | **0** |
| Blocking AST errors (unfailable assertions) | **0** |
| Testable statement parts without a rule | **0 / 2,206** |
| Failing cases without a triage finding | **0** |
| Ungrounded triage or audit claims after retries | **0** |
| Seeded-bug kill rate | mean **72.5%**, range 52.9%–100%, one run caught **17/17** |
| Ready cases executed / verified per run | mean **127 / 88** |
| Non-cache-read tokens per verified case | mean **55,207** |
| Wall time per full run | 228–333 minutes |

The auditor got its own test: **12 planted semantic defects** across three shards, three repeats each. I ran it on two models:

| | Subscription auditor | Paid API auditor |
|---|---|---|
| Recall | 80.6% | 83.3% |
| Precision | **79.9%** | 69.7% |
| Caught in all 3 repeats | 9 / 12 | 9 / 12 |
| Cash for 9 shards | **$0.00** | $0.68 |

The cheaper auditor missed one more defect across 36 trials, was more precise and more consistent, and cost nothing extra. It became the default.

The whole evaluation — pipeline runs, judge calibration, both auditor arms — spent **$5.12 of a $10.00 hard cash ceiling**.

One more result I am proud of, because it is a *failure caught early*. Faithfulness is scored by an LLM judge from a third model family (also bench-only). Before trusting it, the judge had to agree with a reference key at Cohen's kappa ≥ 0.6. The first calibration attempt scored **κ = 0.424 and failed**. That failure exposed a real defect in my evaluation harness — it stripped the case title and step action, so a strict judge rejected perfectly valid conditional assertions. Fixing the harness (no change to the pipeline or the rubric) lifted it to **κ = 0.628**. The calibration gate cost $0.39 and saved me from publishing numbers produced by a broken judge.

---

## The numbers that did not go my way

If you only publish the green rows, you are doing the thing this project was built to stop. So:

- **Faithfulness is low.** Only **151 of 360 (41.9%)** sampled check items were strictly entailed by their single cited source. Split by kind it is clearer: 54.5% for real check items, but only 15.5% for setup items. The cause is a schema decision of mine: every item carries exactly one source, even when an assertion combines fixture data with a business rule. The fix — multiple sources per item, and separating setup plumbing from requirement checks — is the next schema version.
- **False bug drafts are not zero.** The bar was 0; the mean was **4.5 per run**. Some browser failures were drafted as app bugs when environment signals were missing.
- **Web bugs were harder.** Backend seeded bugs were caught in 53 of 60 bug-runs; web bugs in only 21 of 42. Part of that is an environment problem the triage role itself flagged mid-series: the prebuilt web bundle pointed at a stale local API port. The protocol froze the stack, so I did not patch it mid-series. The one run the report does not list as affected caught 7/7 web bugs.
- **On the flaky-environment scenario, the one seeded bug was missed in all three runs.** Triage spent its attention on dozens of environment outages instead.
- **The series is incomplete.** The secondary held-out scenario (noisy tickets, 0 of 3 runs) was deferred when the weekly model quota ran out, and the prompt-injection control scenario was not run in this series.
- **The repair path is untested live.** No repair proposals were generated in the held-out runs, so "0 lost kills" there is vacuously true. The checks are covered by deterministic tests, not yet by live evidence.
- **Only one execution surface is measured.** The QA core is surface-agnostic, but the only adapter built so far is Playwright (API and web). The adapter boundary is documented, and a few app facts still sit in prompt lines that must move into a target profile before a second surface (mobile with Appium or Maestro, web with Selenium) can reuse the core.

---

## How this would run at a real company

The bench exists to measure the team. Every mechanism in the repository is labelled either **bench-only** (built to measure) or **real** (how the team would work in a delivery process). The real design has two loops:

- **Authoring loop** — Watcher → Strategist → Analyst → Testability → Automation. It runs when a ticket or document changes, off the pull request's critical path. Its output is specs proposed to the application repository.
- **Execution loop** — it runs existing specs on repository events **with zero model calls**. Agents wake only when a test fails: triage drafts a finding, and the Repair Proposer may propose a script fix.

A green run on unchanged specs costs nothing in model tokens. The model is the expensive, slow, fallible part of the system, so the architecture spends it only where judgement is actually needed — and never lets it decide whether its own judgement was good enough.

Two human gates remain, deliberately: the owner approves the test strategy, and the owner approves or rejects findings and repair proposals in the Decision Inbox. Everything between those gates is either a narrow model call or deterministic code.

---

## Try it

The deterministic suite runs with no model calls and no API keys:

```bash
git clone https://github.com/huseyinozturk/agentic-qa-team-demo
cd agentic-qa-team-demo
./scripts/ci.sh
```

It type-checks the orchestrator, runs the unit, integration, AST-mapping, repair and jail-escape suites, checks the generated role contracts and threat model byte-for-byte, and runs a privacy scanner. At the time of writing: **870 tests, 862 pass, 0 fail, 8 Linux-only cases skipped on macOS.**

The repository also ships the full test bench — the mock stack (including a mobile app), the seeded bugs and the scenarios — so you can point **your own** QA agent at it and see what it catches.

- Repository: [github.com/huseyinozturk/agentic-qa-team-demo](https://github.com/huseyinozturk/agentic-qa-team-demo)
- 35-second animated walkthrough: [huseyinozturk.github.io/agentic-qa-team-demo](https://huseyinozturk.github.io/agentic-qa-team-demo/)
- Full evaluation report with every run id and deviation: `docs/eval-report-2026-12.md`

The AI writes the tests. That part is easy now. The hard part is building a system where a test only counts when code can prove it is real — and being honest about the runs where it was not.
