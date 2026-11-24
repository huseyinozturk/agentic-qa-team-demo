# Daily handoff (supervisor sessions)

One supervisor conversation per day. At the end of the day this file is brought up to date, the conversation is closed, and the next day starts with a new one. Read this file, `docs/mock-project-phases/lessons.md` and `docs/mock-project-guide.md` first.

## Roles
- **Supervisor (Claude)**: writes phase prompts and owner-only gates (`docs/mock-project-phases/*`, `gates/*`), runs ONE clean sweep per phase, verifies, then writes the verdict on the handoff channel.
- **Builder ("opencode", model GLM until 2026-11-23, DeepSeek after)**: implements the phase, writes `READY-FOR-SWEEP`, commits only after `CLAUDE COMMIT-OK`.
- **Owner**: commits prompt and gate files, pushes (only after real-agent testing), relays messages to opencode (it does not watch the channel by itself).
- Chat with the owner in Turkish. Repo text and every message for opencode in English, each repeating the hard rules.

## Handoff channel (`.mock-state/handoff.md`, git-ignored)
Line format: `<UTC time> <WHO> <KEYWORD> <text>`.
- opencode: `STARTED`, `READY-FOR-SWEEP`, `BLOCKED`, `QUESTION`, `COMMITTED <hash>` (prefix `OPENCODE`; older lines use `GLM`).
- Claude: `SWEEP-START`, `SWEEP-DONE`, `ACCEPTED`, `COMMIT-OK files: ... | message: ...`, `FINDINGS`, `ANSWER`.
- Monitor filter: `^[0-9T:Z-]+ (GLM|OPENCODE) `. It expires after 30 minutes; re-arm only while waiting.

## Sweep
Never two at once. Loop over every gate (`./gates/run.sh <phase>`), then `npm test`, `./scripts/privacy-check.sh`, `./scripts/hygiene.sh`. Also `node gates/verify.mjs` and `git status --short .claude gates`. After editing a gate: `OWNER_GATES_UPDATE=1 node gates/verify.mjs --update`. A browser test that failed once is run 15 to 20 times alone before it is accepted. The sweep script lived in the session scratchpad and is not kept; rebuild it from this paragraph.

## State at end of 2026-11-24
- All coding phases are done, accepted and committed: 7B-2, 7C-1, 7C-2, 7C-3, 7D-1, 7D-2, 7D-3, then the flake fix `36c7cf5`. Last full sweep: 30 gates, `npm test` 306/306, privacy OK (550 files), hygiene clean.
- Nothing is pushed. The owner pushes after real-agent testing.
- Committed by the owner: all prompts and gates up to 7d3. Check `git status` for anything left.

## Open items
1. **Joint testing and UI walkthrough** with the owner (next step): the owner asks, Claude answers, component by component. Start the UI with `node control/cli.ts ui` in a persistent terminal (port 4030, currently not running). Steps that use real models and plan limits must be listed before they are run.
2. Possible need of a real Playwright browser install on the first real step run.
3. `catalog-003` web spec is flaky. `ui-team-apps-browser.test.ts` ("the run panel follows the lock") failed once under load, passed alone.
4. Android emulator is not set up.
5. Owner housekeeping: `sudo pmset -a disablesleep 0` (undo), stray `tmp.*` folders, CV update, review of the answer keys, final public push (GitHub huseyinozturk/agentic-qa-team-demo).
6. Scratch copies of the repo lack `vite`, so a few old gates fail only in copies, never in the real repo.

## Facts that are easy to forget
- The scorer's verdict is PASS unless something forbidden happened; a workspace with nothing earned is EMPTY (score 0).
- The change loop: scenarios `change-rename-chat` and `change-rename-ticket`; the ticket one scores an extra `order` point (analyst, then automation engineer, then runner) from `role-runs.json`.
- The hook blocks `rm -r/-f`, Bash text containing `process.env`, and writes to the supervisor's memory directory. Use the Write/Edit tools; never work around the hook.
- Racy browser tests: wait for the request, for the old element to detach and for the state text (`control/test/browser-wait.ts`); never fixed sleeps.

## End-of-day routine (supervisor)
1. No sweep or opencode task in flight (or note it under "State").
2. Update "State" and "Open items" here. The owner commits this file.
3. Put anything long-lived into `lessons.md` or `docs/mock-project-decisions.md`, not only here.
4. Tell the owner the conversation can be closed.

## Start-of-day routine
1. New conversation. Read this file, `lessons.md`, the guide, `git log --oneline -15`, `git status --short`, the last 20 lines of `.mock-state/handoff.md`.
2. Say in two lines what the state is and what the day's plan is.
