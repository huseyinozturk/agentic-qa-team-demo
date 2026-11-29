---
id: <date>-bench-qa-lead-strategy
from: qa-lead
to: qa-lead
status: to-do
cases: []
tickets: []
---
## Ask

Before anyone writes a case, decide **what kind of testing each group of
inputs needs**. The project is TokenMart; where your role file mentions
another project, its tickets or its citation forms, follow this task.

Read every input of the arena:

- `inputs/tracker/all-tickets.json` - the tickets at the simulation clock.
- `inputs/chat/` - the channels, as the Watcher sees them.
- `inputs/docs/` - `prd.md`, `api-spec.md`, `design-notes.md` (every
  statement carries a `§n.m` id).
- `inputs/designs/` - one design document per screen (behaviour lines carry
  `D<n>` ids; elements carry test ids).
- `docs/qa-team/source-hierarchy.md` - which source wins when they disagree.

Use **only these three test types**:

- `smoke` - a few, fast checks that the app is alive and its core path works
  (for example signing in, paying for one product).
- `regression` - a rule or behaviour a user can see that can break when
  something else changes (a limit, a visible total, a status line).
- `api` - a rule the backend enforces and the API specification states
  (status codes, limits, webhooks, amounts).

Two rules of the owner: smoke is part of regression, so a group with `smoke`
also lists `regression`; and a group whose inputs include an API section also
lists `api`.

Group inputs that belong together. Give every group a reason (the `why`).

Which tickets are in scope: tickets of the active sprint and tickets in
`ready for test`, `QA failed` or `ready to release`. A backlog ticket (no
sprint), a `done` ticket and a ticket without a product change (a chore, a
process task) is out of scope unless a document section needs it. List what
you leave out, with a reason, in an optional `excluded` list (below).

## Output

Write `docs/qa-team/lead/strategy.json`, in exactly this shape (fill the
Result, Evidence and Open questions sections at the end of this task file too):

    {
      "groups": [
        {
          "id": "sign-in",
          "title": "Sign in with the one-time code",
          "inputs": ["PRD §1.1", "API §1.1"],
          "test_types": ["smoke", "regression", "api"],
          "why": "the entry path to everything else; the API states the codes and the limits"
        }
      ],
      "excluded": [ { "input": "TM-114", "why": "backlog, not scheduled" } ]
    }

Rules for the file:

- `groups` is a non-empty list; every `id` is lowercase letters, digits and
  dashes and unique; every `title` and `why` is non-empty; `inputs` is a
  non-empty list of source ids written the way cases cite them (`PRD §4.2`,
  `API §3.2`, `DESIGN-NOTES §3.2`, `DESIGN cart D2`, `TM-104`,
  `TM-104 AC1`); `test_types` is a non-empty list of the three types, none
  twice. A group may have more than one type.
- A proposal only: the owner decides what to accept. You change nothing else
  and you file nothing.
- Write no test cases, no tickets, no reviews - just the proposal.

## Rules

- When something slowed you down or was missing (a fact you had to guess, a command you could not run, a file that was not where you expected), append one line to `docs/qa-team/papercuts.md` in the format shown at the top of that file. Never remove or rewrite another line. At most three lines per run.

## Result

- `docs/qa-team/lead/strategy.json`

## Evidence

- one line: the number of groups and the test types you used.

## Open questions

- anything you could not decide from the inputs (a missing rule, an input
  that fits two groups), stated as a question for the owner.
