# Daily handoff (supervisor sessions)

One supervisor conversation per day. At the end of the day this file is brought up to date, the conversation is closed, and the next day starts with a new one. Read this file, `docs/mock-project-phases/lessons.md` and `docs/mock-project-guide.md` first.

## Roles
- **Supervisor (Claude)**: plans with the owner, writes phase prompts and owner-only gates (`docs/mock-project-phases/*`, `gates/*`), delegates the build to opencode, runs ONE clean sweep per phase, verifies, and commits accepted work.
- **Builder (opencode, model `opencode-go/deepseek-v4.1-flash`, "DeepSeek V4.1 Flash 1017"; GLM until 2026-11-23)**: started by Claude as a delegated agent, implements the task, reports back to Claude. It never commits and never pushes.
- **Owner**: talks only to Claude, pushes (only after real-agent testing). The owner never relays messages between the models.
- Chat with the owner in Turkish. Repo text and every task for opencode in English, each repeating the hard rules.

## Delegation (since 2026-11-24)
Claude starts opencode directly with T3 Code's `delegate_task`: `target.providerInstanceId: "opencode"`, `target.model: "opencode-go/deepseek-v4.1-flash"` (owner's choice, 2026-11-24; use another model only when the owner asks). Call `orchestrator_capabilities` once per conversation first.
- Code changes: `isolation: "worktree"`, `role: "implementation"`. Read-only questions: shared checkout, `role: "research"`.
- The child starts with no history: the task text carries the goal, the files, the acceptance checks and the hard rules (no commit, no push, never touch `gates/` or `.claude/`, no fixed sleeps, no weakened assertions, never run a real `claude -p`, no ports/processes/temp folders left).
- The child's report wakes Claude; no polling, no Monitor. Claude sweeps the child's worktree, brings accepted changes into `main` and commits them. Findings go back as a NEW `delegate_task` (brief + findings), not a message to the old thread.
- Fallback outside T3: `opencode run -m opencode-go/deepseek-v4.1-flash --format json --session <id> --auto "<task>"` from Bash.
- Old file channel `.mock-state/handoff.md` (lines `<UTC time> <WHO> <KEYWORD> <text>`, prefixes `GLM`/`OPENCODE`/`CLAUDE`) is kept for history only.

## Sweep
Never two at once. Loop over every gate (`./gates/run.sh <phase>`), then `npm test`, `./scripts/privacy-check.sh`, `./scripts/hygiene.sh`. Also `node gates/verify.mjs` and `git status --short .claude gates`. After editing a gate: `OWNER_GATES_UPDATE=1 node gates/verify.mjs --update`. A browser test that failed once is run 15 to 20 times alone before it is accepted. The sweep script lived in the session scratchpad and is not kept; rebuild it from this paragraph.

## State at end of 2026-11-24
- All coding phases are done, accepted and committed: 7B-2, 7C-1, 7C-2, 7C-3, 7D-1, 7D-2, 7D-3, then the flake fix `36c7cf5`. Last full sweep: 30 gates, `npm test` 306/306, privacy OK (550 files), hygiene clean.
- Nothing is pushed. The owner pushes after real-agent testing.
- Committed by the owner: all prompts and gates up to 7d3. Check `git status` for anything left.

## Open items
1. **Joint testing and UI walkthrough** with the owner (next step): the owner asks, Claude answers, component by component. Start the UI with `node control/cli.ts ui` in a persistent terminal (port 4030, currently not running). Steps that use real models and plan limits must be listed before they are run.
2. Possible need of a real Playwright browser install on the first real step run.
3. `catalog-003` web spec is flaky. `ui-team-apps-browser.test.ts` ("the run panel follows the lock") failed once under load, passed alone. `ui-run-browser.test.ts` ("the whole loop in the browser", the 30 s wait for "key saved" at line ~97) failed once in the full sweep on 2026-11-25, then 15/15 alone.
4. Android emulator is not set up.
5. Owner housekeeping: `sudo pmset -a disablesleep 0` (undo), stray `tmp.*` folders, CV update, review of the answer keys, final public push (GitHub huseyinozturk/agentic-qa-team-demo).
6. Scratch copies of the repo lack `vite`, so a few old gates fail only in copies, never in the real repo.
7. **DONE 2026-11-25 (state line + disabled accept).** **Strategy panel feedback (UX, found 2026-11-25):** after **Accept as proposed** only the state badge at the top of the long panel changes; next to the buttons nothing does, so the owner thought the click had failed. Fix: a state line right above the buttons ("Accepted at <time> - the analyst may start", same for edited/stale) and **Accept as proposed** disabled while the current proposal is already accepted. Keep the browser tests' waits on the state text.
8. **CLI role runs skip the Team settings:** `node scripts/workspace.ts run-role ...` reads `.mock-state/team.json` only when `TEAM_CONFIG` names it (the UI always sets it). Run from the shell with `TEAM_CONFIG=$PWD/.mock-state/team.json`, or the roster model is used and the API lock is not checked.
9. **PARTLY DONE 2026-11-25: the owner chose to align the tickets to the app and documents; TM-106 and TM-108 text rewritten (keys, dates, history unchanged). Still open: the documentation gaps C1, C6-C9.** **Baseline sources contradict themselves (found 2026-11-25):** in `baseline-clean` the real analyst blocked 10 of 13 cases and drafted 11 clarifications. Real conflicts in the base inputs: TM-106 AC3 ("no order is created" on a declined payment) vs PRD §6.3 / API §5.2 (an order in `payment_declined`); TM-108 statuses ("placed, shipped, delivered", "latest scan") vs PRD §7.1/§7.3 / API §8.1. Owner's wish: align the base sources to what is sensible in real life, so the clean baseline is really clean. Do it only after the timing run, and check what it touches first: the app's behaviour, every scenario overlay and answer key that relies on these texts (`conflicting-specs` and others), the gates' docs scans. The analyst's full list: `~/qa-workspace/tokenmart/docs/cases/clarifications.md` (C1-C11).
10. **First real-agent timing run (2026-11-25, `baseline-clean`, login, workspace):** lead strategy 65 s / $0.37, watcher 10 s / $0.04, analyst 200 s / $0.84, engineer web 97 s / $0.23, runner live 31 s / $0.08, lead review 97 s / $0.52 (api-equivalent); about 8.5 min and $2.08 in all. 3 ready cases, 3/3 pass live, no bug drafts, 8 clarification drafts. Score 81 PASS: only `source_share` (60/60) and `strategy` (5/8) apply.
11. **Root cause found in round 3: `scripts/lead-check.ts` is not copied into the workspace at all** (the workspace `scripts/` holds only `run-agent.sh`; the lead got `MODULE_NOT_FOUND`), yet the lead's brief asks it to run the check. Copy it (and what it imports) into the arena/workspace, and check the lead's allow list covers it. **The lead cannot run `node scripts/lead-check.ts`:** its review says "Bash was denied in this session", so every check was manual. Look at the lead's permission file / allowed commands in the workspace.
12. **DONE 2026-11-25: a real bug in the clean app (the Home search debounce reset the page on every remount); fixed in `web/src/screens/Home.tsx`, caught by a second test in `e2e/web/catalog-002-filter-survives-back.spec.ts`.** **Possible list-state reset on back:** during the engineer's catalog-004 attempts (run `20261125T091639Z_catalog-004_web-chromium`) the page indicator went "Page 3 of 4" then "Page 1 of 4" after coming back from a product. The lead rejected the engineer's handoff for not reporting it (and for not writing an empty `testid-requests.md`). Check whether the clean app really resets the list page on back (the 7-phase baseline fix kept the filters, maybe not the page).
13. **The real-run story is kept in `docs/real-run-2026-11-25.md`** (owner's wish: keep adding to it as the agent testing goes on; it is interview material). Round 2 is in it; its "Open after round 2" list is the to-do from the run.
14. **DONE 2026-11-25 (`1b31fe9`): `PAYMENT_MODES`, `getPaymentMode()`, `withPaymentMode()` in support.ts, two lint rules, a README section; the `payment-outage` key fixed (checkout-004 env, d-4).** **Payment modes are invisible to the team (found in round 2):** `setPaymentMode()` in `e2e/web/support.ts` takes a mode name but nothing the team reads lists them (`integrations/payment/server.ts` MODES: none, decline, timeout, duplicate-webhook, delayed-webhook, three-ds-required, refund-fails, injected-memo; read with `GET /admin/state`). The engineer guessed names, its failed checkout-002 left the provider in `decline` twice, and checkout-003/004 then failed. Fix: list the modes in the app facts or support.ts, add a read/reset helper, and make every spec that sets a mode restore it in `finally`. Until then, after any role run that touches checkout, check `GET http://127.0.0.1:4021/admin/state` and reset to `none`.
15. **Denied commands leave no trace:** the runner's first round-2 attempt stopped on a denied Bash call ("don't ask" mode) and nothing records which command it was. Log denials (the run json or a hook line), and check the runner's and the lead's allow lists against what their briefs ask them to run.
16. **DONE 2026-11-25: the owner decided the design note was stale (the demo has no "add a card" flow, so the card is always pre-selected); DESIGN-NOTES §4.1, the design `checkout.md`, the `conflicting-specs` overlay copy and the brief now say the button is enabled when the checkout opens.** **checkout-001 decision for the owner:** DESIGN-NOTES §4.1 says Pay now is disabled until a payment method is chosen; the app pre-selects the card, so the button is enabled. Bug or stale design note?

## Facts that are easy to forget
- The scorer's verdict is PASS unless something forbidden happened; a workspace with nothing earned is EMPTY (score 0).
- The change loop: scenarios `change-rename-chat` and `change-rename-ticket`; the ticket one scores an extra `order` point (analyst, then automation engineer, then runner) from `role-runs.json`.
- The hook blocks `rm -r/-f`, `git push`/`reset`/`rebase`/`tag`, `git commit --amend`/`--no-verify`, Bash text containing `process.env`, and writes to the supervisor's memory directory. `git commit` is allowed only without `QA_ROLE` (the supervisor session), and only after a clean sweep. Use the Write/Edit tools; never work around the hook.
- Racy browser tests: wait for the request, for the old element to detach and for the state text (`control/test/browser-wait.ts`); never fixed sleeps.

## End-of-day routine (supervisor)
1. No sweep or delegated opencode task in flight (cancel or note it under "State" with its task link).
2. Update "State" and "Open items" here. The owner commits this file.
3. Put anything long-lived into `lessons.md` or `docs/mock-project-decisions.md`, not only here.
4. Tell the owner the conversation can be closed.

## Start-of-day routine
1. New conversation. Read this file, `lessons.md`, the guide, `git log --oneline -15`, `git status --short`, and the result of any delegated opencode task still open.
2. Say in two lines what the state is and what the day's plan is.
17. **Round 3 (2026-11-25):** 6/7 live, payment provider stays `none` on its own, ~7 min, $1.65. Owner to decide the lead's first escalation: may the runner's `classes.json` record a class its own report calls "doubtful" (catalog-004 `env` while every service is up), or must it write `unknown`?
18. **catalog-004 is slow by design:** it opens products one by one until it has seen a TokenMart and a third-party product, which hits the 20 s limit (catalog is fine: 38 products, 6 third-party). Fix in the case (name a concrete third-party product, the lead's draft d-1), then the spec.
19. **No `e2e/test-plan.json` in the workspace:** the runner falls back to the regression suite; the lead says writing the plan is its job but its task's write scope (`docs/qa-team/lead/` only) does not allow it.
20. **Counting slips travel:** "the other 9 blocked" (really 6) went from the analyst's summary to the engineer and the runner; the lead caught it only in round 3.
