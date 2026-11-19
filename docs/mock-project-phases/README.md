# Phase prompts for building the mock project

The big brief (`docs/mock-project-brief.md`) is the map. These phase files are the **orders**: small, explicit, each ending in a **gate** (a test the builder cannot edit).

## For the owner: how to use this

1. Give the builder these files for **every** phase: `docs/mock-project-plan.md`, `docs/mock-project-brief.md`, this README, and the one phase file you are on. Tell it: "Do phase X. Follow the file exactly."
2. Phases run in order: `phase-0`, `phase-1a`, `phase-1b`, `phase-1c`. Later phases (web, mobile, sellers, shipping, scenarios) get their own files after you have reviewed these.
3. When the builder says it is done, **you** check, in this order:
   ```bash
   cd ~/qa-agents-demo
   git diff --stat -- gates/          # must print nothing: the builder must not touch the gates
   ./gates/run.sh <phase>             # must end with GATE PASSED
   ./gates/run.sh 0                   # earlier gates must still pass
   ./scripts/privacy-check.sh         # must say OK
   ```
4. Read the builder's report (format below). If it says something "was not verified", ask for it to be verified before the next phase.
5. Commit after each passed phase yourself. Do not let the builder commit.

If a gate itself looks wrong, the builder writes it in `docs/mock-project-questions.md`. You decide. Only you regenerate the gate checksums (`OWNER_GATES_UPDATE=1 node gates/verify.mjs --update`).

## For the builder: rules for every phase

0. **Read `docs/mock-project-phases/lessons.md` first.** It lists what broke on a real simulator although every gate passed (Hermes limits, iOS accessibility, Maestro facts). Do not repeat those mistakes.

1. **Do the tasks in the order written.** After each task, run the small check named in it. Do not move on while a check fails.
2. **Never edit anything under `gates/`.** They are the exam. If you think a gate is wrong, write it in `docs/mock-project-questions.md` with the test name and why, then keep going.
3. **Never edit `.claude/`**, `e2e/smoke-allowlist.json`, `docs/qa-team/roster.json` or `docs/qa-team/settings/`. They are owner-only.
4. **Do not commit, push, or run any git write command.**
5. **Do not break what works.** `./scripts/demo.sh`, `npm test` and `./scripts/privacy-check.sh` must still pass at the end of every phase. The old files (`mock-backend/`, `app/`, `fixtures/`, `scripts/fetch.ts` default behaviour) stay as they are unless the phase says otherwise.
6. **No company, person, product or vendor names. No real URLs** (only `example.test`, `localhost`, `127.0.0.1`). No images. No real secrets.
7. **Node 22.18+, TypeScript run directly** (`node file.ts`). Use only Node built-ins plus the `yaml` package. If you want any other dependency, do not add it: write the question in `docs/mock-project-questions.md` and find a way without it.
8. **Keep it simple.** Small files. No frameworks. No clever abstractions. Plain functions.
9. **Write your own tests** where the phase asks. Put them next to the code (for example `be/test/*.test.ts`) and make sure `npm test` runs them (extend the `test` script in the root `package.json`).
10. **Leave nothing behind.** Every server, listener, browser or probe you start must be stopped before you finish; every temp folder a test creates must be removed by that test (`after` hook or `try/finally`, also on early returns and failures); never leave a probe or scratch test in `/tmp`; run only ONE test sweep at a time (shared default ports collide). Before you write the report run `./scripts/hygiene.sh`: it must print `HYGIENE: clean` (the old temp folders from earlier work are the owner's to remove with `./scripts/hygiene.sh clean`; they do not count against you if their count did not grow).
11. **Do not claim anything you did not run.** If a command was not run, say so.

## Environment variables (shared by every tool in these phases)

| Variable | Default | Meaning |
|---|---|---|
| `MOCK_STATE_DIR` | `.mock-state` | Where `state.json` (active scenario, clock) and runtime files live. Git-ignored. |
| `MOCK_TOOLS_DIR` | `mock-tools` | Folder with `tracker/`, `chat/`, `designs/`, `docs/`. |
| `SCENARIOS_DIR` | `scenarios` | Folder with one sub-folder per scenario. |
| `BUGS_REGISTRY` | `bugs/registry.yaml` | The bug and mode registry. |
| `PORT` | per service | HTTP port of a service. |

Every tool must read these variables, so the gates can point them at test data.

## Report format (end of every phase)

```
PHASE <id> REPORT
Built:        <list of files and what each does, one line each>
Commands run: <each command and its result, copied from the terminal>
Gate:         ./gates/run.sh <id>  ->  <the last 5 lines of its output>
Earlier gates: <each ./gates/run.sh result>
Not verified: <anything you did not run, or "nothing">
Questions:    <items you wrote in docs/mock-project-questions.md, or "none">
Decisions:    <items you added to docs/mock-project-decisions.md, or "none">
```

## If you get stuck

- A command fails and you do not understand why: read the error, fix the first error only, run again. Do not rewrite everything.
- A gate test fails: read its name and the assertion message. They say what is expected, with the exact values. Match them exactly (names, numbers, status codes, JSON keys).
- Something is missing from the instructions: choose the simplest option, write the choice in `docs/mock-project-decisions.md`, keep going.
