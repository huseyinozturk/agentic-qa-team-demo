# PHASE 7C-1 REPORT

## Built

- **`scripts/app-facts.ts`** - the facts a role needs, without the app's source.
  `node scripts/app-facts.ts --out <dir>` writes exactly two files:
  `urls.json` = `{ web, api, payment, sellers, shipping }` as
  `http://127.0.0.1:<port>`, with the ports from `WEB_PORT`, `BE_PORT`,
  `PAYMENT_PORT`, `SELLERS_PORT`, `SHIPPING_PORT` (defaults 5173, 4010, 4021,
  4022, 4023); and `testids.json` = `{ static, dynamic }`, sorted and
  deduplicated, exactly what `webTestIds()` finds in `web/src` (ids and template
  prefixes only - no code, no file names). `urls`, `testids` and `writeFacts` are
  exported; importing the file has no side effects. Bad usage (no `--out`, no
  value, extra arguments) is exit 2.
- **`runner/src/weblint.ts`** - `webTestIds()` keeps reading `web/src` when it
  exists (the repository, unchanged); when `web/src` does not exist and
  `app-facts/testids.json` does, it returns that file's ids. Nothing else in the
  runner changes; since its `ROOT` is the folder above `runner/`, a workspace run
  writes to the workspace's `results/runs.jsonl`, never the repository's.
- **`scripts/workspace.ts`** - `installApp(dir)` (exported) is called by `init`
  and `refresh`: it (re)writes `app-facts/`, replaces `runner/` with the
  repository's `runner/src/*.ts` only (no tests, no recordings), and overwrites
  the five e2e files (`e2e/e2e.config.json`, `e2e/smoke-allowlist.json`,
  `e2e/web/playwright.config.ts`, `e2e/web/support.ts`, `e2e/web/README.md`).
  Every other file under `e2e/` (the specs and flows the roles wrote) is left
  byte for byte. The refresh output says `runner`. `arena build` is untouched.
  - `runRole` creates `<workspace>/node_modules` as a symbolic link to the
    repository's `node_modules` for `automation-engineer` and `runner` only, just
    before the call, and removes it after the call (also when the call fails) -
    only when it made the link, and only while it is still a symlink. A real
    folder of that name is never touched; the other three roles never get it; the
    workspace has no `node_modules` at rest.
- **`docs/qa-team/settings/*.json`** - every role denies
  `Read(./node_modules/**)`. The engineer gets `Edit(e2e/web/**)` and
  `Write(e2e/web/**)` (twins) and
  `Bash(node runner/src/cli.ts lint --surface web)`,
  `Bash(node runner/src/cli.ts list --surface web)`,
  `Bash(node runner/src/cli.ts run --surface web --flow:*)`; the runner gets the
  web `lint` and `list` rules (it already had `run:*`). The analyst and the
  watcher still have no shell; nobody may write `app-facts/`, `runner/`,
  `scripts/`, `inputs/`, `.claude/` or `node_modules`.
- **Docs**: `docs/mock-project-guide.md` "The app in the workspace" (what
  `app-facts/` holds and why there is no source, `runner/` and the e2e rules, the
  three runner commands, the temporary `node_modules` link, and that nothing
  starts the app); `docs/mock-project-decisions.md` "Phase 7C-1".
- **Tests** (8, names contain `app-facts`, `workspace-app` or
  `workspace-runner`): `scripts/test/app-facts.test.ts` (2: the two files, the
  stack ports, the real ids, determinism, usage), `scripts/test/workspace-app.test.ts`
  (3: what `init` installs and what it never installs, refresh replacing the
  runner/app facts and keeping the engineer's spec and flow, the `node_modules`
  link for exactly the engineer and the runner and never a real folder) and
  `runner/test/workspace-runner.test.ts` (3: the `webTestIds` fallback, lint/list/
  recorded run inside a workspace with the repository results untouched, and the
  lint refusals for an unknown id and an unapproved `smoke` tag). Every test uses
  temporary folders; the only runs use a fake `claude` first on PATH, and the
  runner is used in lint/list/recorded mode only.

## Verified

- `node --test` on the three new files: 8/8.
- `npm test`: 262/262 (was 254; +8).
- `./scripts/privacy-check.sh`: OK (521 files scanned).
- `./scripts/hygiene.sh`: HYGIENE: clean.
- Hand checks: `app-facts` writes the expected ports and 48 static / 4 dynamic
  ids; a workspace gets `runner/src` (14 files) and the five e2e files and no
  `web/`, `node_modules` or spec; the runner lints (0 specs), lists (empty) and
  records inside the workspace; `init` leaves no `node_modules`, and a run-role
  call for the engineer/runner sees the link while the watcher/lead/analyst do
  not. One bug was found and fixed while building: `fs.rmSync` on a symlink to a
  directory throws `ERR_FS_EISDIR`, so the link is removed with `unlinkSync` (and
  only after checking `isSymbolicLink()`).

## Gate

- `./gates/run.sh 7c1` -> GATE PASSED: phase 7c1 (8/8: app-facts; the bench arena
  unchanged; init's content and its refusals; the runner inside the workspace
  (lint/list/recorded); refresh keeping the specs; the link for exactly the two
  roles; the permissions; docs and own tests).
- Older gates, one at a time: 7b2, 7b1, 7a, 7-0, 6d, 6c, 6b, 6a, 5b, 5a, 4d,
  4c, 4b, 4a, 3d, 3c, 3b, 3a, 2c, 2b, 2a, 1c, 1b, 1a, 0 -> all GATE PASSED.
  Three first attempts were disturbed by things outside this phase and passed on
  a clean re-run: the owner added/edited gate files and `gates/.sums` while the
  sweep was running (`verify` then refused to start the next gates, and 6a's
  `git status` snapshot and 1c's integrity check saw the owner's edit), and the
  live 5a/5b browser suites flaked once under load (`catalog-004: selector`,
  `checkout-002`) and passed on the re-run. Nothing under `gates/` was changed by
  me.
- `npm test` -> 262/262; `./scripts/privacy-check.sh` -> OK (521 files scanned);
  `./scripts/hygiene.sh` -> HYGIENE: clean.

## Not verified

- No app, stack, browser or model was started; the live runner modes are 7C-2.
- No port was busy during this phase (4010/4021/4022/4023/5173 were checked), and
  no process or temporary folder was left behind.
- The workspace's `node_modules` link points at the repository's `node_modules`
  on this machine; a missing repository `node_modules` would make the runner fail
  with its own module error (the link then exists only for the call, as designed).

## Questions

- none.

## Decisions

- The app's **facts** (addresses and test ids) are installed, never its source;
  they live in a top-level `app-facts/` so the 7A refresh of `inputs/` is not
  affected.
- `runner/` carries only `src/*.ts`; the five e2e rule files are overwritten by
  refresh, everything else under `e2e/` is kept.
- The dependencies are a link only for the two roles that drive the runner and
  only for the duration of the call.
