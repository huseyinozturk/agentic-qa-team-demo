# Agentic QA v2 baseline

This is the deterministic Day 1 baseline. The role contracts are generated in
[CONTRACTS.md](CONTRACTS.md); that file is the source-backed summary of each
role's inputs, output, evidence, billing, and gate.

## Roles

The eight roles are watcher, strategist, analyst, testability-judge,
automation-api, automation-web, triage-drafter, and auditor. The orchestrator
is the only component that hands work from one role to another.

## Tests and CI

Run the complete project test suite with `npm test`; for live test counts, use
the test runner output. Run the no-model CI checks with:

```sh
./scripts/ci.sh
```

The CI script runs the project tests, verifies the protected gates, checks the
generated role contracts, runs the privacy check, and runs the local benchmark
checker when that optional tool is installed.

## Deterministically enforced today

- The manifest requires per-role billing, positive run/token/turn caps, reads
  scopes, and named deterministic gates.
- The engine checkpoints atomically and checks caps before and after each
  attempt, pausing with `paused_budget` before the next attempt. An in-flight
  attempt, or an already-started concurrent shard, may exceed a cap by up to
  one attempt. USD caps count only `api-capped` roles, and token caps exclude
  `cacheReadTokens`. Completed work resumes without re-running it.
- Role outputs are schema-validated by deterministic gates with bounded retries.
- Writes, Bash commands, API-key stripping, workspace isolation, and the
  cross-model auditor invariant are checked in code.
- CI checks CONTRACTS.md byte-for-byte and makes no model
  calls.

## Known gaps carried from roadmap section 1.1

- `mapping.ts` is a deterministic regex/static scanner, not an AST-based
  scanner.
- The macOS jail protects files but the network remains open. The job's
  OpenCode home, including copied authentication tables, can be read inside
  the jail.
- The automation roles still run their allowed Bash commands inside that jail;
  the roadmap later replaces this with a typed runner outside the agent jail.
- The auditor's per-shard context reduction is an estimate based on file size,
  not a full-run token measurement.
- The roadmap's external source references have not been independently
  verified here.
- `reads:` scopes are currently manifest/prompt declarations only; kernel
  filesystem enforcement is planned for Day 4.
