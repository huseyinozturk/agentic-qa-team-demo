# Roadmap: ideas to add to the agentic QA team

> **Superseded (4 Dec 2026) by [`roadmap-agentic-qa.md`](roadmap-agentic-qa.md).** Items 1 and 3 now exist in another form in v2 (`runVerifyGate`, the cross-model `auditor`), and item 2 in part as the `security-order-access` scenario. The text below is kept as written.
>
> **Status: ideas, nothing is built yet.** Each item was found in a bookmarked X post (24 Nov 2026) and judged against how this repo works today. Order is a suggestion, not a commitment.

## How to read this

Each item has: where the idea came from, what it would change in this repo, what "done" looks like, and what to watch out for. The repo facts below come from the README, `.claude/hooks/pretool-guard.mjs`, `scripts/lead-check.ts`, `scripts/file-tickets.ts`, `be/server.ts` and `scenarios/README.md`. I did not read every file, so check the "touches" lists before starting.

Two constraints apply to every item:

- `.claude/**` is owner-only (deny rules in `.claude/settings.json`, and `PROTECTED_WRITES` in the hook). An agent cannot edit the hook or the agent definitions. Any change there is a patch the owner applies by hand. Put the logic in `scripts/` so the hook only has to call it.
- Anything that sends data outside the machine is an outward action and needs a flag the owner types (the same pattern as `--approve` and the `--agents` money gate).

---

## 1. Verification gate

**Idea.** The Claude Code team lets Claude commit only after a `verify` step ran, and blocks the commit otherwise. Sources: ClaudeDevs, Berk Aladağ, Ömer Faruk Demiral (posts of 16–18 Nov).

**Today.** The Lead can re-derive evidence with `node scripts/lead-check.ts`, and `file-tickets.ts` refuses without the owner's approval. Nothing forces the Lead to run the check before drafting or filing, so a prompt that skips it still gets as far as the approval step.

**What to build.**
- `scripts/verify-gate.ts` with two commands: `run` (runs `lead-check`, lint and the privacy check, writes `docs/qa-team/lead/verify-stamp.json` with a hash of the task files and drafts) and `check` (exit 3 when the stamp is missing, stale or holds a rejection).
- `scripts/file-tickets.ts` calls `check` first and refuses before it even shows the approval prompt.
- Owner patch for `.claude/hooks/pretool-guard.mjs`: block a Write to `tickets-to-file.json` or a `status: done` handoff while the stamp is missing or stale. Add self-test cases to the hook.

**Done when.** A draft cannot be filed after any change to a task file or the drafts unless the gate ran again. Tests cover missing, stale and failing stamps, and the demo (`./scripts/demo.sh`) still passes with the gate in its flow.

**Watch out.** The demo scripts call `file-tickets.ts`; they need the `run` step added. Keep the gate mechanical (no model involved), like `lead-check` today.

**Touches.** `scripts/` (new file, `file-tickets.ts`), `scripts/test/`, `scripts/demo-classic.sh`, owner patch to the hook.

---

## 2. Prepared security questions as scenarios

**Idea.** A list of 7 questions to ask an agent before shipping a vibe-coded app. Source: digital ghost (17 Nov). Examples: what does a user see when they put someone else's id in the URL, which API key reaches the browser, what happens when a form is submitted 500 times in a minute, what the database permissions are.

**Today.** The bench has 14 scenarios with answer keys (`scenarios/<name>/expected.yaml`, checked by `control expected check`) and a registry of seeded backend bugs in `bugs/registry.yaml`. None of the seeded bugs is a security defect.

**What to build.**
- New seeded backend bugs, each behind a flag in `bugs/registry.yaml`, for example: an order endpoint that skips the owner check (`GET /orders/:id`), a token or key included in a response, no rate limit on `/otp/verify`, and a missing authorization check on `/admin/*`.
- A scenario `security-prerelease` that turns them on, with a docs overlay containing the pre-release checklist and an answer key saying which question each bug answers.
- Cases for the Analyst to find, with sources, and an `expected_failure_classes` entry for each.

**Done when.** `node control/cli.ts expected check security-prerelease` passes, a recorded run scores against the key, and every new bug has a unit test in `be/test/` that fails with the flag on.

**Watch out.** Seeded bugs must stay fake and local. `/admin/*` is currently open on purpose (the bench uses it), so decide first whether it counts as a seeded bug or as bench plumbing. Keep fake secrets in the `FAKE`, `DEMO` or `EXAMPLE` form the redactor tests expect.

**Touches.** `be/server.ts`, `be/*.ts`, `bugs/registry.yaml`, `bugs/README.md`, `docs/seeded-bugs.md`, `scenarios/security-prerelease/`, `be/test/`.

---

## 3. Cross-model audit of the Lead's review

**Idea.** Have a second, different model audit the Lead's handoff review, for example "Claude with a headless Codex audit". Source: Calvin Luttrell (21 Nov). The point is that a model from another family has different blind spots.

**Today.** `lead-check.ts` re-derives evidence mechanically, and the roster lets every role pick its model (`scripts/team-config.ts`). Both reviewers are Claude models. `codex` is not installed on this machine; `claude` is.

**What to build.**
- `scripts/cross-audit.ts`: builds an evidence packet from a handoff (task file, cited files, the mechanical verdict), redacts secrets with `scripts/redact.ts`, sends it to an auditor command set in `QA_AUDITOR_CMD`, and writes the answer to `docs/qa-team/lead/audits/`.
- Default is a dry run that prints the packet. Sending needs an explicit flag, because the packet leaves the machine.
- A fake auditor command for tests, so the suite never needs network or a login.
- The auditor may only disagree. A disagreement goes to the owner; it never overrides the mechanical check.

**Done when.** A planted wrong handoff that the mechanical check cannot see (for example a case that cites a real source for a wrong reason) is flagged by the fake auditor in a test, and the dry run shows exactly what would be sent.

**Watch out.** This item sends project content to another vendor. Decide what may leave first (the packet should hold evidence, not whole documents). Cost and login handling should follow `scripts/run-agent.sh`: opt-in, capped, logged to `docs/qa-team/cost.tsv`. If Codex stays uninstalled, a different Claude model is a weaker but free first step.

**Touches.** `scripts/` (new), `scripts/test/`, `docs/qa-team/roster.json` if an auditor role is added (owner edit), `docs/safety.md`.

---

## Suggested order

1. Verification gate: smallest, fully local, no new data flows.
2. Security scenarios: biggest value for measuring the team, needs the most new code.
3. Cross-model audit: last, because it needs a decision about what may leave the machine.

## Not planned (from the same bookmarks)

- Running agents inside a VM (Hangar, 20 Nov) as extra isolation for `--agents`: worth revisiting once the arena runs longer jobs.
- Prompt-cache cost line in `scripts/cost-report.ts` (Eray Usta, 23 Nov): small and independent, can be done any time.
- Local small models for read-only roles: test with the `injection-storm` scenario before trusting them.
