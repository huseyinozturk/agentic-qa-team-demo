# Mock project: questions for the owner

## Q1 (phase 1b): the be-demo gate fixture is invalid YAML - RESOLVED

The owner fixed the fixture (the description value is now quoted, the colon replaced with a
hyphen) and regenerated the gate checksums. After the fix, `./gates/run.sh 1b` passes 19/19,
including `a scenario applied before start turns its backend flags on at boot`. Kept here as
a record; no action outstanding.

- **Gate test:** `gates/phase-1b.test.ts` -> `test('a scenario applied before start turns its backend flags on at boot')`
- **What happened:** the test ran `control/cli.ts scenario apply be-demo` against
  `gates/fixtures/scenarios-be/be-demo/scenario.yaml` and expected exit 0. The apply failed
  because line 2 of that fixture was not valid YAML:

  ```yaml
  description: Gate fixture: turns a backend bug and a backend mode on at start
  ```

  An unquoted plain scalar cannot contain a colon followed by a space, so every YAML parser
  rejected the file ("Nested mappings are not allowed in compact mappings at line 2, column 14").
  Verified directly with the `yaml` package (the parser phase 1A ordered us to use).

- **Why I could not fix it:** the file lives under `gates/`, which the builder must never edit.
