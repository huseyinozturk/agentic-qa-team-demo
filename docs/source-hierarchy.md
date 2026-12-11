# Source hierarchy

When two sources disagree, the higher one **is the expected result**: the case follows it and stays ready. The disagreement is sent to the owner of the lower source, who updates it. A case is blocked only when no source gives a step's expectation; then the question is sent and the case waits for the written answer.

| Rank | Source | Owner (fake) | Cited as |
|---|---|---|---|
| 1 | Product requirements | Product | `PRD §2.2` |
| 2 | API specification | Backend team | `API §2.2` |
| 3 | Design notes | Design | `DESIGN-NOTES §2.1` |
| 4 | Screen designs | Design | `DESIGN checkout D1` |
| 5 | Ticket acceptance criteria | Ticket owner | `TM-104 AC2` |
| 6 | Ticket comments and chat | anyone | never a source for a case step on its own |
| - | A written answer to a clarification | the person asked | `Clarification C1` |

Every case, every step and every expectation names at least one source. A step without a source is rejected.
