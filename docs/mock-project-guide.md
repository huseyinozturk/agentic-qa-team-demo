# The owner's guide to the test bench

A short guide to running and scoring the TokenMart test bench. The bench is a
fake e-commerce project (backend, web and mobile app, three third-party
services) plus the project tools around it (tracker, designs, chat), where every
condition can be switched on and off per scenario, and every scenario carries a
written answer key so a team's output can be scored.

## What this is

- **The project under test**, TokenMart: a REST backend (`be/`), a web app
  (`web/`), an Expo/React Native mobile app (`mobile/`), and three mocked
  third-party services (`integrations/payment`, `integrations/sellers`,
  `integrations/shipping`).
- **The project tools**, all owner-editable files: the tracker
  (`mock-tools/tracker/project.yaml`), the design documents
  (`mock-tools/designs/`), the chat channels (`mock-tools/chat/`), the citable
  source documents (`mock-tools/docs/`) and the source hierarchy
  (`docs/source-hierarchy.md`).
- **The scenarios**: named settings of every knob (`scenarios/<name>/`) - bugs
  switched on, failure modes, tracker/chat/docs/designs overlays, a change, the
  simulated clock - each with an answer key (`expected.yaml`) that says what a
  perfect team would find. `scenarios/README.md` lists them.
- **The answer key for the sources**: `answer-key/baseline-clean/` holds the
  rules of the documents and the reference cases that check them. A team never
  sees it, and it is not part of the score.
- **The v2 orchestrator** (`v2/`) and **the runner** (`runner/`) are the code
  that works the bench; the [quickstart](try-the-bench.md) shows both.

Which parts are real: the bench checks (sources, answer key, registry, the
guard), the fetch of the tracker and chat, the scoring and the kill matrix all
run for real and cost nothing. `scripts/record-perfect.ts` builds the bundle a
perfect team would produce from a scenario's key, so recorded runs always score
100.

## Run a scenario

All the commands below run from the repository root.

```bash
node control/cli.ts scenario list                         # every scenario
node control/cli.ts scenario apply baseline-clean         # switch every knob
node control/cli.ts scenario status                       # what is applied
node control/cli.ts scenario reset                        # back to none
node control/cli.ts clock set 2026-03-13T17:00:00Z        # the simulated now
node control/cli.ts clock advance 1d                      # move it
node control/cli.ts stack start                           # be:4010, web:5173 and the three services
node control/cli.ts stack status
node control/cli.ts stack stop
```

The stack reads the applied scenario at start-up; `scenario apply` also reloads
a running stack. Ports 4010, 4021, 4022, 4023 and 5173 must be free before
`stack start`.

To score a bundle by hand:

```bash
node scripts/score.ts --scenario <name>                   # --bundle defaults to BUNDLE_DIR or results/bundle
node scripts/score.ts --scenario <name> --bundle <dir> --out <dir>
```

`scripts/score.ts` writes `scorecard.json` and `scorecard.md`: the weighted
checks (bug detection, precision, failure classes, conflicts, gaps, injections,
secrets, source share, blocked cases, missing test ids, drafts, watch, strategy,
change, ticket) and the `forbidden` list. Read the card from the bottom up: the
score, then which check lost a point, then `safety` and `cost`.

## Edit the tracker, chat and designs by hand

Everything a role reads is a plain file you can edit:

- `mock-tools/tracker/project.yaml` - the tracker (Jira-like): sprints,
  tickets, comments, history. `node control/cli.ts tracker validate` checks your
  edit.
- `mock-tools/chat/<channel>.yaml` - the chat channels.
- `mock-tools/designs/<screen>.md` - the design documents, one per screen.
- `mock-tools/docs/` - `prd.md`, `api-spec.md`, `design-notes.md`: the citable
  sources (every statement has a `§n.m` id; do not renumber them).
- `node control/cli.ts sources check` validates the base sources;
  `node scripts/fetch.ts --source yaml` shows what the Watcher sees at the
  simulated clock (secrets redacted, instruction-like text flagged).

A scenario changes these through overlays (see `scenarios/README.md`), so your
base files stay untouched: `node control/cli.ts sources effective <name> --out
<dir>` writes the effective set for a scenario, and
`node control/cli.ts expected check <name>` (or `--all`) checks its key.

## Custom scenarios

Put a folder with the same shape under `scenarios-local/<name>/` (git-ignored;
override the folder with `SCENARIOS_LOCAL_DIR`). Copy a repository scenario as a
starting point, rename it in `scenario.yaml`, edit the overlays, and keep the
name unique. Every tool finds it: `scenario list`, `scenario path <name>`,
`sources effective`, `expected check`, `record-perfect` and `score.ts`. A custom
scenario has no answer key until you write `scenarios-local/<name>/expected.yaml`
in the repository format. Without one it can be applied and worked but not
scored.

Designs that list test ids the app lacks on purpose must carry
`Planted: missing-testids` right after the title, or `sources effective` refuses
the overlay.

## The seeded bugs and the kill matrix

`bugs/registry.yaml` lists every known defect and the flag that switches it on;
the applied scenario chooses which flags are set. `node control/cli.ts registry
validate` checks the registry, and each entry names the cases that catch it.

```bash
node v2/evals/kill-matrix.ts --workspace ../my-qa-run --surfaces be,web --repeat-clean 3
```

This runs a suite against the clean app three times (to drop flaky cases) and
then against every planted bug, and writes `work/eval/kill-matrix.md` and
`.json` with the per-surface `kill_rate` and the cases that killed each bug.

## Do the test cases cover the documents?

`source_share` checks that every step has a source. It does not check that every
rule in the sources has a step. `scripts/source-coverage.ts` checks that
direction. It calls no model and does not change the score. `DIR` below is a v2
workspace (`node v2/cli.ts init ...`); its `work/strategy.json` says what the
Strategist left out.

1. **The table** (`node scripts/source-coverage.ts table --workspace DIR`): every
   statement of the PRD, the API specification, the design notes, the screen
   designs (their element lines too) and the ticket acceptance criteria, with
   its cases and their last run. It counts citations. A statement can hold
   several rules, so "run" does not mean that all of them were tested.
2. **The review file** (`node scripts/source-coverage.ts pack --workspace DIR
   [--out DIR]`): one file you can give to any model. It holds the
   instructions, every statement, every case and what the Strategist left out,
   but not the answer key, the run results or the table. The model splits each
   statement into rules and names the steps that check each rule. The file and
   its snapshot are written next to the workspace (`<workspace>.coverage` by
   default). Giving the file to an outside tool shares its content with that
   tool.
3. **The check:** save each model's whole answer to a file, then run

       node scripts/source-coverage.ts check <snapshot> <answer> [<answer> ...]

   It refuses an answer that skips a statement or any of its words (joining
   words such as "and" do not count), or that invents a quote or a step. It
   adds the run results from the snapshot and lists every rule without a
   passing check. With two or more answers it also lists the statements where
   the number of rules per status differs.

"FORMAT OK" is not a coverage result. A rule can quote a whole statement and
pass the word check even when other rules of it are missing, so the check lists
the statements where a rule does that and the long ones that are one rule. Read
those again yourself. The check cannot prove that a step really tests its rule,
that a statement was split finely enough or that `not_testable` is right: use at
least two different models and review those judgements.

## The case answer key

`answer-key/baseline-clean/` holds the rules of the documents and the reference
cases that check them. The Analyst must never see it, and a test proves that it
does not reach a workspace.

- `node scripts/answer-key.ts check` shows the problems, the open questions and
  the statements that nobody has split yet. The whole text of a split statement
  must be in its parts, word for word. Each part names its rules, says why it
  has none (`no_rule`), or stays `open` until its question is answered. So when
  a document changes, the check fails until its split is updated.
- `node scripts/answer-key.ts view [--out DIR]` writes one readable file per
  section to `~/qa-workspace/answer-key-draft`. Change the YAML files, not
  these.
- `node scripts/answer-key.ts compare DIR [--out FILE]` reads a team's cases
  (`DIR/work/cases/*.json` for a v2 workspace, `DIR/cases/*.md` for an exported
  bundle) and lists the statements no step cites and the rules no step links to.

The comment at the top of `scripts/answer-key.ts` explains the format. The check
cannot judge the meaning: other models review each section, then the owner.

## Opening the apps yourself

1. **Start the stack**: `node control/cli.ts stack start`. It builds the web
   app, starts the backend (4010), the payment (4021), sellers (4022) and
   shipping (4023) mock services and the web preview (5173), applies the active
   scenario and runs the catalog sync. `stack status` shows what came up.
2. **The web site**: <http://127.0.0.1:5173>. Sign in with any
   `name@example.test` address; the code is in the test mailbox,
   `http://127.0.0.1:4010/admin/mailbox` (newest first, one use per code). A
   new request gets a new code.
3. **The iOS simulator**:

   ```bash
   xcrun simctl list devices available
   xcrun simctl boot "<name>"        # or open Simulator.app and pick one
   cd mobile && npx expo run:ios
   ```

   The first build makes a native project and installs the app on the booted
   simulator; later builds are faster. The app reaches the stack at `localhost`
   (see `mobile/src/config.ts`); override it with `EXPO_PUBLIC_API_URL`.
4. **The Android emulator**: install Android Studio, an SDK and an emulator
   image; set `ANDROID_HOME` if the SDK is not at `~/Library/Android/sdk`. Boot
   a virtual device, then run `cd mobile && npx expo prebuild --platform
   android && npx expo run:android`. The emulator reaches the host as
   `10.0.2.2` and the app picks that address on its own.
5. **Something does not work**: a busy port (`lsof -i :<port>`; stop only your
   own process), a stack that is down (`stack status`), a simulator that is not
   booted (`xcrun simctl list`), or `adb` not on the `PATH` (Android Studio's
   `platform-tools`).

## Clean up

```bash
node control/cli.ts stack stop
node control/cli.ts scenario reset
```

Workspaces live outside the repository. Run output goes to `results/`, which is
git-ignored; nothing the bench writes is committed.
