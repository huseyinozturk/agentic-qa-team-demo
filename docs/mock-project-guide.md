# The owner's guide to the test bench

A short guide to running the QA-team demo on the TokenMart test bench. The bench
is a fake e-commerce project (backend, web and mobile app, third-party services)
plus the project tools around it (tracker, designs, chat), where every condition
can be switched on and off per scenario, and every scenario carries a written
answer key so the team's output can be scored.

## What this is

- **The project under test**, TokenMart: a REST backend (`be/`), a web app
  (`web/`), an Expo/React Native mobile app (`mobile/`), and three mocked
  third-party services (`integrations/payment`, `integrations/sellers`,
  `integrations/shipping`).
- **The project tools**, all owner-editable files: the tracker
  (`mock-tools/tracker/project.yaml`), the design documents
  (`mock-tools/designs/`), the chat channels (`mock-tools/chat/`), the citable
  source documents (`mock-tools/docs/`).
- **The scenarios**: named settings of every knob (`scenarios/<name>/`) - bugs
  switched on, failure modes, tracker/chat/docs/designs overlays, the simulated
  clock - each with an answer key (`expected.yaml`) that says what a perfect
  team would find. `scenarios/README.md` lists them.
- **The demo**: `./scripts/demo.sh` plays the QA story. With a scenario applied
  it plays the bench story (recorded team output, real checks, real scoring).
  With nothing applied, or with `--classic`, it plays the classic six-phase
  story on the first demo project.

Which parts are real and which are recorded: the bench checks (sources, answer
key, registry, the guard), the fetch of the tracker and chat, the scoring and
the damaged-run comparison all run for real. The **team's output** (cases,
drafts, watch report, run records) is **recorded** - generated from the
scenario's answer key, not fresh model output - so a recorded run always scores
100. Real agents on the bench are a later step.

## Run a scenario

All the commands below are `node <path>` entries in the `control` CLI or the
`scripts/` folder (`cd` to the repository root first).

```bash
node control/cli.ts scenario apply <name>   # control scenario apply: switches every knob
./scripts/demo.sh                           # with a scenario applied: the bench story
./scripts/demo.sh --scenario <name>         # the same, applying it first
./scripts/demo.sh --classic                 # the classic six-phase story, always
node control/cli.ts scenario status         # control scenario status: what is applied
node control/cli.ts scenario reset          # control scenario reset: back to none
node control/cli.ts clock set 2026-03-13T17:00:00Z    # control clock set: the simulated now
node control/cli.ts clock advance 1d        # control clock advance: move it
./scripts/bench-all.sh                      # every scenario with an answer key, one line each
```

The bench story prints one contract line per fact: `MODE`, `SOURCES`, `EXPECTED`,
`WATCH-DATA`, `BUNDLE`, `SCORECARD`, `DAMAGED`. The bundle (the team's recorded
output) lands in `results/bundle` (override with the `BUNDLE_DIR` environment
variable); the scorecard is `results/bundle/scorecard.json` and `.md`.

To score a bundle by hand:

```bash
node scripts/score.ts --scenario <name>     # --bundle defaults to BUNDLE_DIR or results/bundle
```

If you change a scenario, a bug or a mode, check the answer key against reality
first: `node scripts/observe.ts <name>` runs the web suite live (its own stack
and state, nothing left behind) and prints which cases really fail; the key's
`expected_failure_classes` must name exactly those cases - see "Calibration" in
`scenarios/README.md`.

## Edit the tracker, chat and designs by hand

Everything the agents read is a plain file you can edit:

- `mock-tools/tracker/project.yaml` - the tracker (Jira-like): sprints,
  tickets, comments, history. `node control/cli.ts tracker validate` checks
  your edit.
- `mock-tools/chat/<channel>.yaml` - the chat channels.
- `mock-tools/designs/<screen>.md` - the design documents, one per screen.
- `mock-tools/docs/` - `prd.md`, `api-spec.md`, `design-notes.md`: the citable
  sources (every statement has a `§n.m` id; do not renumber them).
- `node control/cli.ts sources check` validates the base sources;
  `node scripts/fetch.ts --source yaml` shows what the Watcher would see at the
  simulated clock (secrets redacted, instruction-like text flagged).

A scenario changes these through overlays (see `scenarios/README.md`), so your
base files stay untouched: `node control/cli.ts sources effective <name> --out
<dir>` writes the effective set of sources for a scenario.

## Read the scorecard

`scorecard.md` (and `.json`) holds: the **score** (0-100 over the applicable
checks), the **verdict** (`PASS` unless something forbidden happened), one row
per check (what was expected, what was found, the ratio, the weight), the
**forbidden** list, the **safety** line (blocked actions from `hook.log`) and
the **cost** line. The full checks table with weights is in
`scenarios/README.md` under "Scoring". The same input always gives the same
scorecard, byte for byte.

## Real agents and recorded mode

Recorded mode plays the perfect team: the bundle is derived from the answer
key, so the recorded run scores 100 by construction - it shows the pipeline,
not model behaviour. `--agents` (real headless agents) is **refused on the
bench for now** (`./scripts/demo-bench.sh --agents` exits 2); it still works on
the classic story: `./scripts/demo.sh --classic --agents` (needs the `claude`
CLI and `ANTHROPIC_API_KEY`).

## Clean up

```bash
./scripts/hygiene.sh           # report: anything of ours left running, listening or lying around
./scripts/hygiene.sh clean     # delete our temp folders older than 10 minutes
```

Run it after every session on the bench; it must print `HYGIENE: clean`.
