# Mock project: build decisions

One line per decision: **topic, decision, reason**. Decisions come from
`docs/mock-project-brief.md` section 4 (which resolves the TBDs in
`docs/mock-project-plan.md`). New decisions discovered while building are added
here with the phase that made them.

| Topic | Decision | Reason |
|---|---|---|
| Runtime | Node 22.18+, TypeScript run directly (`node file.ts`), no build step | Zero setup, already how the runner and the repo work |
| Backend | Plain Node HTTP, **SQLite through the built-in `node:sqlite`** | No native dependencies, real database, state survives restarts |
| API spec | **OpenAPI 3.1 in YAML** (`be/openapi.yaml`) plus numbered statements in `mock-tools/docs/api-spec.md` (`§2.1` style) | The Analyst cites `API §2.1`; keeps the existing citation format checkable |
| Web stack | **Vite + React + TypeScript**, selectors via `data-testid`, same kebab-case names as the mobile `testID`s | Light, fast, no server framework to fight; selector parity across surfaces |
| Web e2e | **Playwright** for web; Maestro stays for iOS and Android | Gives the Automation engineer two "selected frameworks", which is realistic |
| Mobile | Expo / React Native, one codebase for iOS and Android; the current `app/` moves to `mobile/` in phase 3 | Already decided in the plan; matches the existing demo setup |
| Failure switches | One runtime control endpoint per service (`GET /admin/state`, `POST /admin/mode`), driven by scenario files and the `control` CLI | A condition changes with one command and no rebuild |
| Seeded bug switches | **Runtime feature flags** served by the backend (`GET /flags`); web and mobile read them at start | The same build can be buggy or clean; bugs toggle per scenario |
| Tracker | **One YAML file**, `mock-tools/tracker/project.yaml` (schema in brief section 6) | The plan says the file is the tool; owner edits it by hand |
| Ticket types | `story`, `bug`, `task`, `chore` | Covers the cases the agents must tell apart |
| Statuses | `to-do`, `in progress`, `ready for test`, `QA failed`, `ready to release`, `done` | From the plan; `ready for test` is the agents' trigger state |
| Sprint | A ticket has an optional `sprint`; the Watcher flags `ready for test` only for the **active** sprint, backlog tickets are "not scheduled", and a sprint ending with open tickets produces a carry-over event | Gives sprint boundaries a testable effect |
| Designs | **Structured Markdown per screen** (`mock-tools/designs/<screen>.md`); agents read text, not images, in v1; add an `image:` field later when the owner supplies real examples | Text is citable and diffable |
| Chat | YAML files per channel, with threads; **no direct messages** (out of scope on purpose) | Same pattern as the tracker; matches the safety model |
| Daily analysis | A plan entry `watch-daily` (08:30) in `e2e/test-plan.json`, run by cron or by `control clock advance` in the bench | Reuses the plan mechanism |
| Environments | `local` (all services on this machine) and `staging` (same code, different seed and data volume), selected by `--env`; the run lock covers every device or browser the Runner drives | Reuses the runner's env and lock concepts |
| YAML parser dependency | We add the **`yaml` npm package**: Node has no built-in YAML parser and the tracker, chat, scenarios and bug registry are YAML. It is the only new dependency in phases 0 to 1C | Parsing YAML by hand would be error-prone; `yaml` is pure JavaScript, offline, no native code |

## Phase 1A implementation decisions

- **Relative env-var paths resolve from the repo root**, not the current directory, so every tool behaves the same from any cwd.
- **Chat threads are flattened** in the fetch output: a thread reply is a message like any other, with its own `at` time.
- **The effective view normalizes optional fields** (`sprint: null`, `labels: []`, empty `description`) so consumers always see the documented keys.
- **`scenario apply` stores the clock normalized** (`toISOString()`), so `scenario status` and `clock now` agree exactly.

