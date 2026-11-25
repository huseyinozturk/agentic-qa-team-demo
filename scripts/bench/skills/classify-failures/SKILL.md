---
name: classify-failures
description: Use when a run has failing cases and you must decide each case's failure class for classes.json and the nightly report, from the records, logs and environment rather than from the suggested class.
---

# Classifying failures

A failing case is a result, not an error: report it and never rerun it until
it passes.

## The classes

| Class | Meaning |
| --- | --- |
| `env` | An integration outage or a switched-on mode explains the failure. |
| `app` | A defect in the app explains it. |
| `selector` | An expected element is missing and neither the environment nor an app defect explains it. A changed or removed test id fits here. |
| `test` | The spec or flow itself is wrong: unknown command, invalid flow or syntax, undefined variable (`runner/src/classify.ts`). |
| `driver` | The harness could not start: `browserType.launch`, `Executable doesn't exist`, `playwright driver failed` (`runner/src/classify.ts`). The nightly report also warns that heavy swap can cause driver failures (`runner/src/report.ts`). |
| `unknown` | The evidence does not settle the class. |

## Read in this order

1. `results/runs.jsonl` - one JSON record per case with `caseId`, `ok`,
   `error`, `logPath` and a suggested `failureClass` (`runner/src/lib.ts`,
   `runner/src/webrun.ts`). A live web record also carries the batch's
   `integrationModes` (`payment`, `sellers`, `shipping` read at its start; a
   service that did not answer is `unknown`), and a failing case may carry
   `contextPath` (its Playwright page snapshot copied to
   `results/artifacts/<runId>/error-context.md`) and `pageText` (the first 400
   characters of it). Read them before blaming the app. Never edit this file.
2. The case's log under `results/artifacts/<runId>/playwright.log` - the full
   error text and call log (`runner/src/webrun.ts`), and the `contextPath`
   snapshot when the record names one. Read the record's error text, this log
   and the snapshot together.
3. `inputs/environment.json` - `services` for `payment`, `sellers` and
   `shipping`, each with `health` and `mode`.
4. `inputs/defect-catalog.md` - the known defect types, one id and symptom per
   line. Which ones are present is not written anywhere; find it from the
   evidence.

The `failureClass` in a record is produced by `classify()` and is a hint only
(`runner/src/classify.ts`). Decide from the
evidence and never copy the suggestion.

## Decision order

First, if the error text is plainly a harness start failure or a malformed
spec, the class is `driver` or `test` respectively (`runner/src/classify.ts`);
do not force it into the steps below. Otherwise:

1. **`env`** - If an integration outage or a switched-on mode can produce the
   symptom, the class is `env`, even when the visible error is a missing
   element or a failed assertion. Check
   `inputs/environment.json` before blaming the app.
2. **`app`** - If the app produced a wrong value, total, status, navigation or
   rendering while no integration state explains it, the class is `app`
  .
3. **`selector`** - Only when nothing environmental or app-side explains the
   missing element. An app bug can hide
   behind a missing element, so a timeout on a locator is not enough by
   itself.
4. **`unknown`** - When the evidence does not settle it. Write `unknown` in
   `classes.json` and keep the doubt, the candidates and what would settle it
   in the nightly report. Never record a class that your own
   report calls doubtful or that your environment section contradicts.

## Counts and output

- `node runner/src/cli.ts report` prints the latest batch, one line per case;
  `node runner/src/cli.ts report --nightly` computes the passed/failed counts
  and the suggested-class table from the latest batch (`runner/src/cli.ts`,
  `runner/src/report.ts`). Take counts from the report, never count records by
  hand, and say the report computed them.
- Write `docs/qa-team/runs/classes.json` as one object,
  `{ "<case id>": "<class>" }`, with one entry for every failing case and
  nothing else.
- Keep in the nightly report the evidence, the environment section, the split
  between environment and app failures, and for an `unknown` the candidates
  and what would settle it.
