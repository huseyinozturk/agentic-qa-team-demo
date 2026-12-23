# Messy onboarding fixture (bench-only)

A small, invented project that looks like the first day at a new customer:
no test ids, prose requirements without tags, an outdated design note and thin
tickets. It exists only to test the onboarding behavior of the QA team at `$0`;
nothing here is a template for a real project. There is no running application
behind it, so tests use a fake suite executor.

The onboarding roadmap (`docs/adr/startup-onboarding-roadmap.md`) names the
phase that handles each problem.

| Planted problem | Where | Handled by |
|---|---|---|
| The app declares no `data-testid` at all | `qa-project.yaml` (`testids: none`) | Phase 1a |
| Requirements are untagged prose | `docs/PRD.md` | free-text intake (exists today) |
| Vague wording ("quickly", "a reasonable time", "user-friendly") | `docs/PRD.md` | Phase 1b |
| A negative rule with no stated outcome (inactive suppliers) | `docs/PRD.md` | Phase 1b |
| A question only the owner can answer (who may delete) | `docs/PRD.md` | Phase 1c |
| An outdated design that contradicts the PRD (button name) | `docs/DESIGN.md` | Phase 1c |
| A ticket with only a title, and one without acceptance criteria | `docs/tickets.json` | Phase 1b, Phase 1c |
