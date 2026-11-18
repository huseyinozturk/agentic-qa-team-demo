# Chain prompt: do phases 3B, 3C and 3D in a row, unattended

Paste the text in the box into the builder's session. It continues the phase that is already running (3B) and then does 3C and 3D, committing after each phase whose gates pass.

```text
Chain mode. Read this whole message first.

You are working in ~/qa-agents-demo. You are finishing Phase 3B right now. Do these phases in this order, one after the other, without waiting for me:
  1. Phase 3B   docs/mock-project-phases/phase-3b.md   (already running: finish it)
  2. Phase 3C   docs/mock-project-phases/phase-3c.md
  3. Phase 3D   docs/mock-project-phases/phase-3d.md
For every phase, read docs/mock-project-phases/README.md again, read the phase file fully, and follow its tasks in numbered order, exactly as written.

A phase is DONE only when ALL of these are true:
  - ./gates/run.sh <phase> prints GATE PASSED, and every earlier gate (down to 0) still prints GATE PASSED;
  - npm test passes;
  - ./scripts/privacy-check.sh prints OK;
  - git diff --stat -- gates/ .claude/ prints nothing that you changed (you never edit those folders).

When a phase is DONE, and only then, make exactly ONE commit for it, with this exact command and message:
  Phase 3B:  git add -A && git commit -m "Phase 3B: shipping service, shipments and tracking"
  Phase 3C:  git add -A && git commit -m "Phase 3C: mobile app, mobile flows, ios and android runner surfaces"
  Phase 3D:  git add -A && git commit -m "Phase 3D: seeded mobile bugs, mobile flows, mobile scenarios"
This is the ONLY exception to the rule "do not run git commit". Never run git push. Never amend, rebase, reset or force anything. Never commit a phase whose gates do not all pass. Never edit gates/ or .claude/.

After the commit, write the phase report (README format) into docs/mock-project-reports/<phase>.md (create the folder), run git add docs/mock-project-reports && git commit -m "Report for phase <id>" , and start the next phase.

STOP RULES (important, nobody is watching):
  - If the same gate test still fails after you tried three genuinely different fixes, or if you used more than 80 tool calls on one failing problem, STOP. Write docs/mock-project-blocked.md (the phase, the failing test name and message, what you tried, what you think is wrong, whether you suspect the gate itself). Do NOT commit that phase. Do NOT start the next phase. End your turn.
  - If a gate test looks wrong, write it in docs/mock-project-questions.md with the test name and why, and keep working on everything else. If it is the only thing blocking you, stop as above.
  - If something outside the phase file is needed (a new dependency, a deleted file, a changed gate), do not do it. Stop as above.
  - Never claim something works if you did not run it. Never hide a failure with a skip, a retry or a sleep.

When all three phases are done, write docs/mock-project-chain-report.md: for each phase the commit hash, the last lines of its gate output, what you did not verify, and any open question. Then stop.
```

Notes for the owner:
- The builder commits itself in this mode. Nothing is pushed.
- If it stops, it leaves `docs/mock-project-blocked.md`. The supervisor (Claude) reads it in the morning.
- Phase 3C and 3D gates never use a simulator. The simulator checks are done by the owner and the supervisor afterwards.
