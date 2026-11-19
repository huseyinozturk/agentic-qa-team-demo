# Phase 4A: design documents, document overlays, `control sources`

**Goal:** the Analyst's sources become switchable per scenario. Today `mock-tools/designs/` is empty and a scenario's `docs:` and `designs:` keys do nothing. After this phase a scenario can replace or add a PRD, API spec, design notes or a screen design, and one command writes the *effective* set of sources for the agents to read.
**Read first:** `docs/mock-project-phases/lessons.md`, README rules, brief sections 5.1, 5.5 and 6, `control/scenario.ts`, `control/tracker.ts` (the overlay merge you copy the style of), `mock-tools/docs/*.md`.
**Done when:** `./gates/run.sh 4a` prints `GATE PASSED: phase 4a`, and gates 3d, 3c, 3b, 3a, 2c, 2b, 2a, 1c, 1b, 1a, 0 still pass.
No new dependencies. Nothing here needs a simulator or a browser.

## Citation ids (already in use, do not change them)
Every requirement in `prd.md`, `api-spec.md` and `design-notes.md` has an id like `§4.2`. Agents cite `PRD §4.2`, `API §3.1`, `DESIGN-NOTES §4.1`. Keep every existing `§` line exactly as it is (the gate checks that none disappeared). The new design files use the same style with their own prefix, see Task 1.

## Task 1: the base design documents
Create one Markdown file per screen in `mock-tools/designs/` (a Figma-like export, written as text), these seven: `sign-in.md`, `catalog.md`, `product.md`, `cart.md`, `checkout.md`, `order.md`, `order-tracking.md`.
Each file has exactly this shape:
```markdown
# Design: <Screen name>
Screen id: <same as the file name without .md>
Owner: Design (a fake role). Fourth in the source hierarchy, after PRD, API spec and design notes.

## Elements
- `<testid>`: <what it is, one line>        # use the real testIDs of the web and mobile app

## Behaviour
D1 <one sentence, one checkable behaviour>
D2 <...>
```
Rules: at least 4 elements and 3 behaviour lines (`D1`, `D2`, ...) per file; every `testid` listed must exist in the app (see "Known testids" below); every behaviour must be true of the baseline app (no bug flag on) and must not contradict the PRD or API spec; no company or person names, only fake roles. Agents cite a design line as `DESIGN <screen id> D2`.
Check: `node control/cli.ts sources check`.

## Known testids
A testid is **known** when it appears in the source of the web app (`web/src/**`, as `data-testid="..."`) or the mobile app (`mobile/App.tsx`, `mobile/src/**`, as `testID="..."`). A template id such as `product-card-${p.id}` counts as the pattern `product-card-.+`. Write this as one exported function `knownTestIds()` in `control/sources.ts`; the gate uses the same rule.

## Task 2: overlays for docs and designs
A scenario can already name `docs:` and `designs:` (relative paths inside the scenario folder). Make them work.
- `designs: overlays/designs/` is a folder. A file with the **same name** as a base design replaces it; a file with a **new name** adds a screen.
- `docs: overlays/docs/` is a folder. A file named `prd.md`, `api-spec.md` or `design-notes.md` replaces that base document; any other `.md` name adds a document (for example `release-notes.md`).
- Only `.md` files are allowed in an overlay folder. A sub-folder, a symlink or any other file type is an error.
- The paths must stay inside the scenario folder (no `..`, no absolute path, no symlink that leaves it).
- The base tools folder is `$MOCK_TOOLS_DIR` (default `mock-tools`), scenarios are in `$SCENARIOS_DIR`, as everywhere else.
Extend `validateScenario` in `control/scenario.ts` so that a missing folder or a path that breaks these rules is reported like the tracker and chat overlays are (`missing designs overlay: <path>`, `missing docs overlay: <path>`, `overlay path leaves the scenario folder: <path>`, `overlay folder may only contain .md files: <name>`). `scenario apply` must refuse a scenario with such a problem.

## Task 3: `control sources`
New commands in `control/cli.ts` (code in a new `control/sources.ts`):
- `node control/cli.ts sources check`: validates the **base** sources (the seven design files and three docs): shape from Task 1, no duplicate `§` or `D` ids inside one file, every listed testid exists. Prints `sources ok` and exits 0, or prints one problem per line (naming the file and the value) and exits 1.
- `node control/cli.ts sources effective <scenario> --out <dir>`: writes the effective sources of a scenario into `<dir>` (created if missing, emptied of its own earlier output only: it writes a file `<dir>/.sources-manifest.json` and never deletes anything it did not write): `<dir>/docs/*.md` and `<dir>/designs/*.md`, base files with the overlay applied. Also writes `<dir>/sources.json`: `{ "scenario": ..., "files": [ { "path": "docs/prd.md", "origin": "base" | "overlay-replaced" | "overlay-added", "sha256": "..." } ] }`, sorted by path. Same input gives byte-identical output.
- `node control/cli.ts sources effective <scenario> --out <dir>` also refuses (exit 1, names the problem) when the effective set has a duplicate `§` or `D` id inside one file, or a design that lists a testid that is not in the app **only if** the overlay did not mark it (see below).
- Overlays may *deliberately* contain conflicts with another source (that is the point of the conflict scenarios in phase 4B). So `sources effective` does **not** compare documents with each other. It only checks shape, ids and files.
- A design overlay may list testids that do not exist in the app **if** its first line after the title is `Planted: missing-testids` (the missing-testIDs scenario). Then those testids are accepted, and `sources.json` carries `"planted": ["missing-testids"]` on that file.
Own tests: at least **6** in `control/test/` (replace, add, deterministic output, bad overlay file type, path escape, duplicate id).

## Task 4: the agents read the effective sources
`scripts/fetch.ts` and `scripts/briefs.mjs` read documents and designs from fixed paths today. Do **not** change what they do by default. Add one optional environment variable `SOURCES_DIR`: when it is set, a tool that lists or reads documents or designs reads them from `$SOURCES_DIR/docs` and `$SOURCES_DIR/designs` instead of `mock-tools/`. If you find no tool that reads these folders, write that in `docs/mock-project-decisions.md` and skip this task (do not invent one). Own test: at least **1**.

## Task 5: docs
- `mock-tools/README.md`: the design file shape, how to cite each source (`PRD §4.2`, `API §3.1`, `DESIGN-NOTES §4.1`, `DESIGN cart D2`), the overlay rules, and the three commands.
- `scenarios/README.md`: the `designs:` and `docs:` keys with a short example.
- `docs/mock-project-decisions.md`: heading `Phase 4A` (the id style for designs, why overlays are not cross-checked, the `Planted` marker).

## Task 6: run everything
```bash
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
```

## Do not
- Do not remove or renumber any existing `§` line.
- Do not put a conflict between two documents into the **base** sources. The baseline is consistent; conflicts live in overlays (phase 4B).
- Do not edit `gates/` or `.claude/`.
- Do not write a design behaviour you cannot see in the running baseline app.

Write the report in the format from the README.
