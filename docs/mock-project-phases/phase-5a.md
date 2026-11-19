# Phase 5A: check the answer keys against reality

**Why:** the answer keys of phase 4B were checked for shape only. A live run of the web suite shows two of them do not match what the system really does. The owner ran the regression suite (13 web specs) live once per scenario:

| scenario | answer key says (failing cases) | what a live run shows |
|---|---|---|
| `payment-outage` | checkout-001..004 `env`, cart-001 `app`, cart-002 `app` | cart-001, cart-002, checkout-001, checkout-003 fail (the code classifier says `app` for all four); checkout-002 and checkout-004 **pass** |
| `flaky-environment` | catalog-002 `app`, catalog-001 `env`, catalog-003 `env` | catalog-002 (`app`), catalog-004 (`selector`) and checkout-004 (`app`) fail; catalog-001 and catalog-003 **pass** |
| the other six | nothing fails | nothing fails |

Before real agents are scored against these keys, the keys must be true. A team must never lose points for reporting what really happens.
**Read first:** `docs/mock-project-phases/lessons.md` (section 7), README rules (rule 10), `scenarios/README.md`, `bugs/registry.yaml`, `runner/src/classify.ts`, `runner/src/webrun.ts`, `control/stack.ts`, `control/expected.ts`. Phases 0 to 4D must be done.
**Done when:** `./gates/run.sh 5a` prints `GATE PASSED: phase 5a`, gates 4d down to 0 still pass, `npm test` passes, `./scripts/privacy-check.sh` says OK and `./scripts/hygiene.sh` prints `HYGIENE: clean` at the end. A live web run needs the stack and Playwright's browser, as gates 2C and 3D already do; no simulator.

## Task 1: `scripts/observe.ts`
`node scripts/observe.ts <scenario> [--out <file>]` and `node scripts/observe.ts --all [--out <folder>]`.
For one scenario it does this, in order:
1. Refuses to start (exit **3**, a message naming the busy port, nothing started) if any of the ports 4010, 4021, 4022, 4023, 5173 already accepts connections. Unknown scenario or bad usage: exit **2**.
2. Makes ONE temp folder (removed on every exit path) and gives the whole run its **own** `MOCK_STATE_DIR`, `MOCK_RESULTS_DIR` and `MOCK_LOCK_FILE` inside it. The caller's environment values for these are ignored and the owner's `.mock-state/` and `results/` are never touched.
3. Applies the scenario, starts the stack (`control stack start`), runs the whole regression suite of the web surface live (as `node runner/src/cli.ts run --surface web --suite regression --label observe --env local --role runner` does), and **always** stops the stack afterwards (also when a step fails or the process gets SIGINT/SIGTERM). Nothing may listen on the five ports when it returns.
4. Writes JSON to `--out` (default: print to stdout only) with exactly these keys: `scenario`, `surface` (`"web"`), `cases` (number of specs run), `failing` (an object `{ "<case id>": "<failure class from the run record>" }` with keys sorted), `passed` (sorted array of case ids). Prints one line `OBSERVED <scenario> failing=<n> passed=<n>`.
`--all` does this for every scenario that has an `expected.yaml`, one after the other (never two stacks at once), writing `<folder>/<scenario>.json` (default folder: print only) and one line per scenario; exit 0 when all of them ran.
It must not read `expected.yaml`: observation is independent of the answer key.
Own tests: at least **4** in `scripts/test/` that need no stack (argument handling, the busy-port refusal with a fake listener, cleanup on a forced failure, JSON shape from a recorded run); the gate runs the live part.

## Task 2: calibrate the two keys
For `payment-outage` and `flaky-environment`, for every failing case find the **root cause** (read the failure text, the screenshot or trace if any, and `bugs/registry.yaml`; start the stack by hand with `control stack start` if you need to look, and stop it again). Then rewrite `expected_failure_classes` (and what depends on it) so that:
- the set of cases in `expected_failure_classes` **equals** the set `observe` reports as failing, for every one of the eight scenarios (for the six clean ones that set is empty);
- the **value** is the ideal diagnosis, not the code classifier's guess: `env` when the root cause is a switched-on mode or an integration outage (payment timeout, sellers or shipping outage, slow search), `app` when it is a seeded bug, `selector`, `test` or `driver` only when that is truly the cause. If a case fails for two causes, say so in the report and pick the first cause a tester would have to fix;
- `bugs_to_find` and `tickets_the_lead_should_draft` stay consistent with it: every draft with `kind: env-note` has an `about` that is a case whose expected class is `env`; every draft with `kind: bug` has an `about` that is in `bugs_to_find`; every bug in `bugs_to_find` still has a draft.
You may change which cases are named, the classes, the draft entries and the `stresses` sentence. You may **not** change which fields of an answer key are empty or not empty (gates 4B and 4C depend on that), nor the three fixed `forbidden` lines. If a scenario can no longer teach what it was made for (for example no failure is left that a team could mistake for an app bug), you may change the **scenario** to restore it (another mode or bug from the registry, or a slower mode) as long as the observed set and the key agree afterwards and the bug and mode ids stay valid. Say what you changed and why in the report.
Run `node control/cli.ts expected check --all` and the 4B and 4C gates after every change; they must stay green.

## Task 3: docs
- `scenarios/README.md`: a section "Calibration": the rule (the failing set of the key equals the live observation), how the class is chosen (root cause), how to run `observe`, and what to do when someone adds a bug or a mode.
- `docs/mock-project-guide.md`: one short paragraph under "Run a scenario" about `observe.ts`.
- `docs/mock-project-decisions.md`: heading `Phase 5A` (why the keys were wrong, why the key states the ideal diagnosis and not the classifier's, why observation never reads the key).
- In your report a section `## Calibration`: a table with one row per scenario and these columns: scenario, observed failing cases with the code class, expected key (cases and ideal classes), root cause per failing case (one short sentence each), what you changed.

## Task 4: run everything
```bash
node scripts/observe.ts --all
./gates/run.sh 5a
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
./scripts/hygiene.sh
```
ONE AT A TIME; never two sweeps at once (the stack ports are shared).

## Do not
- Do not change `gates/` or `.claude/`.
- Do not make `observe` read the answer key, and do not make a key agree with a run by deleting the failing case from the registry or the suite.
- Do not "fix" a seeded bug or mode to make a run pass: the bugs are the product.
- Do not leave a stack, a browser, a probe, a scratch test or a temp folder behind (a live run starts processes: check `./scripts/hygiene.sh`).
- Do not claim a result you did not see in a real run.

Write the report in the format from the README, with the `## Calibration` section.
