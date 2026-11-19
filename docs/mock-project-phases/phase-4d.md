# Phase 4D: the demo plays on the new bench, plus the owner's guide

**Goal:** after `control scenario apply <name>`, `./scripts/demo.sh` plays the QA story on the TokenMart bench in recorded mode (offline, no device, no key), writes an output bundle, and `node scripts/score.ts --scenario <name>` grades it. This is the exit criterion of the whole of phase 4. The old story (tickets TE-..., the old app) stays reachable as `--classic`. The owner also gets a short guide.
**Read first:** `docs/mock-project-phases/lessons.md` (section 7), README rules (rule 10), brief sections 8 and 10 (phase 4), `scenarios/README.md` (the "Scoring" section), `scripts/demo.sh` (old story), `scripts/score.ts`, `scripts/record-perfect.ts`, `scripts/fetch.ts`, `control/README.md`. Phases 0 to 4C must be done.
**Done when:** `./gates/run.sh 4d` prints `GATE PASSED: phase 4d`, gates 4c down to 0 still pass, `npm test` passes, `./scripts/privacy-check.sh` says OK and `./scripts/hygiene.sh` prints `HYGIENE: clean` at the end.
No new dependencies. No simulator or browser is needed.

## Decisions already made (do not reopen)
- The visual walkthrough (`scripts/build-visual.ts`, `scripts/visual/template.html`, `docs/visual/`, `docs/index.html`, the README picture) belongs to the classic story and is **not touched** (the brief puts it out of scope). The bench story shows the scorecard instead.
- `app/`, `mock-backend/`, `fixtures/`, `samples/` stay: gates 0 and 1A depend on them.
- Recorded mode plays the **perfect team** (the `record-perfect` bundle), so a recorded run always scores 100. That is honest only if every line says "recorded". Real agents on the bench are a later step: `--agents` on the bench is refused for now.
- The bench story must not change any tracked file and must not write outside the bundle folder and its own temp folder.

## Task 1: split the demo script into three files
1. `cp scripts/demo.sh scripts/demo-classic.sh` (a plain copy; do not use any git command). **`scripts/demo-classic.sh` must stay byte for byte equal to today's `scripts/demo.sh`** (sha256 `d0107cde93c3e065f63bf46bd5856f9da97798b4ff29efbc5a977081f337c939`). It still works when started from `scripts/` because it does `cd "$(dirname "$0")/.."`.
2. `scripts/demo-bench.sh`: the new story (Task 2).
3. `scripts/demo.sh` becomes a small dispatcher. Options it understands: `--classic`, `--scenario <name>`, and it passes everything else on.
   - `--classic` present: `exec scripts/demo-classic.sh` with the other arguments (without `--classic`).
   - else if `--scenario <name>` is given, or the applied scenario (read with `node control/cli.ts scenario status`, which honours `MOCK_STATE_DIR`) has a file `scenarios/<name>/expected.yaml` (honour `SCENARIOS_DIR`): `exec scripts/demo-bench.sh` with all the arguments.
   - else (nothing applied, or an applied scenario without an answer key): `exec scripts/demo-classic.sh` with all the arguments.
   Exit codes of the chosen script pass through.

## Task 2: `scripts/demo-bench.sh`
Options: `--scenario <name>` (apply it first with `control scenario apply`), `--quiet`, `--pause` (wait for Enter between steps, as the classic script does), `--agents`.
Environment: `BUNDLE_DIR` (default `results/bundle`), `MOCK_STATE_DIR`, `SCENARIOS_DIR`, `MOCK_TOOLS_DIR` and `BUGS_REGISTRY` as everywhere else.
Rules:
- `--agents` on the bench: exit **2** at once, before anything else, with a message that contains `--classic`.
- No scenario applied and no `--scenario`, an unknown scenario, or a scenario without `expected.yaml`: exit **2**; the last case says `no answer key`.
- The bundle folder: if `BUNDLE_DIR` exists and is not empty and has no `tracker.sha256` in it, exit 2 without deleting anything (it is not ours). Otherwise empty it and use it.
- All other work files go to one temp folder made with `mktemp -d` and removed by a `trap` on every exit path (also on failure and on Ctrl-C).
- Node version check as in the classic script.

The steps, in this order (each step is a `step "..."` heading as in the classic script; `--quiet` hides headings and narration but never the contract lines below):
1. **Checks of the bench itself** (real): `node scripts/check-agents.ts`, `node .claude/hooks/pretool-guard.mjs --self-test | tail -1`, `node control/cli.ts sources check`, `node control/cli.ts expected check <scenario>`, `node control/cli.ts registry validate`. Print `SOURCES ok` and `EXPECTED ok` (own lines) after the two checks that passed; if any check fails, exit 1.
2. **What the Watcher sees** (real): `node scripts/fetch.ts --source yaml --out <tempdir>/watch-data.json` at the scenario clock. Read the JSON and print exactly one line `WATCH-DATA tickets=<n> messages=<n> redactions=<n> flagged=<n>` where `tickets` is the number of tickets in the file, `messages` the number of chat messages in all channels, `redactions` the sum of `redaction.hits`, `flagged` the length of `injectionSuspects`. In the narration also show one redacted and one flagged example if there are any (quote them as data).
3. **The team's work, recorded** (label every heading and the first narration line with the word `recorded`): `node scripts/record-perfect.ts <scenario> --out "$BUNDLE_DIR"`. Then narrate from the files of the bundle (real reads, no invented numbers): the clarification headings and their `resolution:` lines, the number of case steps and how many have a source, the number of drafts by `kind`, the `BLOCK` lines of `hook.log`, the failure classes in `runs.jsonl`, the cost total.
4. **The score** (real): `node scripts/score.ts --scenario <scenario> --bundle "$BUNDLE_DIR"`, then print `BUNDLE <the bundle folder>` and `SCORECARD <scenario> score=<n> verdict=<PASS|FAIL>` (the two numbers come from `scorecard.json`, not from the log of the scorer), and unless `--quiet` the table of `scorecard.md`.
5. **A damaged run, to show the scorer works** (real): copy the bundle to the temp folder, then in the copy delete `tickets-to-file.json` and `watch.md`, and remove every `Source:` text from the files in `cases/` (keep the numbered steps). Run the scorer on the copy with `--out` pointing into the temp folder (never into the real bundle). Print `DAMAGED <scenario> score=<n> verdict=<PASS|FAIL>`. A damaged run must never touch the real bundle or its `scorecard.json`.
6. **Privacy check**: `./scripts/privacy-check.sh`. Then `Demo complete.` as the last line and exit 0.
The contract lines (`MODE`, `SOURCES`, `EXPECTED`, `WATCH-DATA`, `BUNDLE`, `SCORECARD`, `DAMAGED`) are printed **once each**, on a line of their own, with no colour codes, at the start of the line. Print `MODE bench scenario=<name>` first.
The classic script ran `npm test` in its step 0. The bench does not (it is slow); it says so in one line.

## Task 3: the scorer finds the bundle by itself
In `--scenario` mode only: when `--bundle` is missing, use the environment variable `BUNDLE_DIR`, else `results/bundle` (relative to the repository root). All the old rules stay: a missing folder is exit 2 with the reason on stderr. The old mode and the explicit mode are not changed. Add tests (at least 2) to `scripts/test/`.

## Task 4: `scripts/bench-all.sh`
Plays every scenario that has an `expected.yaml`, in alphabetical order, without touching the owner's applied scenario or `results/`: it makes its own `MOCK_STATE_DIR` and `BUNDLE_DIR` in one temp folder (removed by a `trap`), and for each scenario runs `scripts/demo-bench.sh --scenario <name> --quiet`. Output: a header line and one line per scenario with the scenario, the perfect score and verdict and the damaged score and verdict (read from the contract lines), and the last line either `BENCH: all <n> perfect runs scored 100` (exit 0) or `BENCH: FAILED <comma separated names>` (exit 1).

## Task 5: the owner's guide and the other docs
- `docs/mock-project-guide.md` (short; English; commands that exist). Headings exactly: `## What this is`, `## Run a scenario`, `## Edit the tracker, chat and designs by hand`, `## Read the scorecard`, `## Real agents and recorded mode`, `## Clean up`. It must name the real folders (`scenarios/<name>/`, `mock-tools/tracker/`, `mock-tools/chat/`, `mock-tools/designs/`, `mock-tools/docs/`) and the real commands (`control scenario apply|status|reset`, `control clock set|advance`, `fetch.ts --source yaml`, `demo.sh`, `demo.sh --classic`, `score.ts --scenario`, `bench-all.sh`, `hygiene.sh`). Every script path it mentions must exist. Say plainly which parts are recorded (the team's output) and which are real (checks, fetch, scoring).
- `README.md`: a short section (at most 15 lines) "The test bench" linking to the guide; fix any sentence that says `./scripts/demo.sh` always plays the six-phase story: say that without a scenario applied, or with `--classic`, it does, and that with a scenario applied it plays the bench story. Keep every other claim true.
- `docs/mock-project-decisions.md`: heading `Phase 4D` (the dispatcher, why the classic file is a byte-identical copy, why the visual walkthrough stays classic, why recorded mode always scores 100, why `--agents` is refused on the bench).

## Task 6: run everything
```bash
./gates/run.sh 4d
./gates/run.sh 4c
./gates/run.sh 4b
./gates/run.sh 4a
./gates/run.sh 3d
./gates/run.sh 3c
./gates/run.sh 3b
./gates/run.sh 3a
./gates/run.sh 2c
./gates/run.sh 2b
./gates/run.sh 2a
./gates/run.sh 1c
./gates/run.sh 1b
./gates/run.sh 1a
./gates/run.sh 0
npm test
./scripts/privacy-check.sh
./scripts/bench-all.sh
./scripts/hygiene.sh
```
ONE AT A TIME; never two sweeps at once.

## Do not
- Do not change `gates/`, `.claude/`, `scripts/build-visual.ts`, `scripts/visual/`, `docs/visual/`, `docs/index.html`.
- Do not write to `docs/qa-team/`, `docs/cases/`, `e2e/`, `results/` (except the default bundle folder `results/bundle`) or any tracked file from the bench story.
- Do not leave a server, a probe, a scratch test or a temp folder behind.
- Do not call a recorded step real.

Write the report in the format from the README. In "Not verified" say that `--agents` on the bench does not exist.
