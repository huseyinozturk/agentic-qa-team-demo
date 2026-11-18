# Phase 0: scaffolding and decisions

**Goal:** create the empty monorepo layout, write down the decisions, add the one dependency. Nothing runs yet.
**Read first:** `docs/mock-project-phases/README.md` (the rules), brief sections 3 and 4.
**Done when:** `./gates/run.sh 0` prints `GATE PASSED: phase 0`.

## Tasks (in order)

### Task 1: create the directories
Create these directories (empty directories are fine, but see task 2):

```
be   web   mobile   integrations/payment   integrations/sellers   integrations/shipping
mock-tools/tracker   mock-tools/designs   mock-tools/chat   mock-tools/docs
scenarios   bugs   control
```

Do not move or delete anything that exists. `app/` and `mock-backend/` stay where they are.

### Task 2: one README per top-level new folder
Create `README.md` in each of: `be`, `web`, `mobile`, `integrations`, `mock-tools`, `scenarios`, `bugs`, `control`.
Each README is 3 to 8 lines: what belongs in this folder, which phase fills it, and which brief section describes it. At least 80 characters each. Example for `be/`:

> Backend of the mock shop (REST, SQLite). Filled in phase 1B. Described in docs/mock-project-brief.md section 4 and 5. Started with `node be/server.ts`.

### Task 3: the decisions file
Create `docs/mock-project-decisions.md`. It is a table or list with one line per decision: **topic, decision, reason**. It must contain every topic below, using these exact words in the topic names. Take the decisions from section 4 of the brief. Add one more entry named **YAML parser dependency**: we add the `yaml` package, because Node has no built-in YAML parser and the tracker, chat and scenarios are YAML; it is the only new dependency in phases 0 to 1C.

Topics: `Runtime`, `Backend`, `API spec`, `Web stack`, `Web e2e`, `Mobile`, `Failure switches`, `Seeded bug switches`, `Tracker`, `Ticket types`, `Statuses`, `Sprint`, `Designs`, `Chat`, `Daily analysis`, `Environments`, `YAML parser dependency`.

### Task 4: add the dependency
In the repository root run `npm install yaml`. This changes `package.json` (a `dependencies` entry) and creates `node_modules/yaml`. Make sure `.gitignore` contains `node_modules/` (it should already) and add a line `.mock-state/`.

### Task 5: check nothing broke
Run, one by one, and fix problems you caused:

```bash
npm test
./scripts/privacy-check.sh
./scripts/demo.sh
```

### Task 6: run the gate
```bash
./gates/run.sh 0
```
It runs the demo too, so it takes about a minute. Fix the first failing test, run again, until it passes.

## Do not
- Do not create any code yet.
- Do not touch `gates/`.
- Do not remove `app/` or `mock-backend/`.

Then write the report in the format from the README.
