# mock-tools/

The mocked project tools around the app, all owner-editable: `tracker/`
(Jira-like board in one YAML file), `designs/` (Figma-like design documents,
one Markdown file per screen), `chat/` (Slack-like channels as YAML) and
`docs/` (PRD, API spec, design notes - the citable sources for the Analyst).
Filled from phase 1A on. Described in docs/mock-project-brief.md sections 3, 5
and 6. Agents never write here; the owner edits these files by hand.

## The sources and how to cite them

| Source | File(s) | Cite as |
|---|---|---|
| Product requirements | `docs/prd.md` | `PRD §4.2` |
| API specification | `docs/api-spec.md` | `API §3.1` |
| Design notes | `docs/design-notes.md` | `DESIGN-NOTES §4.1` |
| Screen design | `designs/<screen>.md` | `DESIGN cart D2` |

Every requirement line has a `§n.m` id; every screen design line has a `Dn` id.
Do not renumber existing ids - cases cite them.

## The design file shape

One Markdown file per screen (`sign-in.md`, `catalog.md`, `product.md`,
`cart.md`, `checkout.md`, `order.md`, `order-tracking.md`):

```markdown
# Design: <Screen name>
Screen id: <file name without .md>
Owner: Design (a fake role). Fourth in the source hierarchy, after PRD, API spec and design notes.

## Elements
- `<testid>`: what it is, one line        (real testIDs of the web and mobile app)

## Behaviour
D1 one checkable sentence
D2 ...
```

At least 4 elements and 3 behaviour lines per file; every listed testid must
exist in the app (web `data-testid` or mobile `testID`); every behaviour must
be true of the baseline app and consistent with the PRD and API spec.

## Overlays (per scenario)

A scenario can replace or add sources (phase 4A):

- `designs: overlays/designs` - a folder of `.md` files. A file with the same
  name as a base design replaces it; a new name adds a screen.
- `docs: overlays/docs` - a folder of `.md` files. `prd.md`, `api-spec.md` or
  `design-notes.md` replace that document; any other name adds a document.

Only `.md` files directly in the overlay folder are allowed (no sub-folders, no
symlinks, nothing else); the path must stay inside the scenario folder. A
design overlay may deliberately list testids the app does not have **if** its
first line after the title is `Planted: missing-testids` (the
missing-testIDs scenario).

## The three commands

```bash
node control/cli.ts sources check                      # validate the base sources
node control/cli.ts sources effective <scenario> --out <dir>
# writes <dir>/docs/*.md, <dir>/designs/*.md, <dir>/sources.json
# (origins: base | overlay-replaced | overlay-added; sha256 per file)
```

`sources effective` merges the base with the scenario's overlays and writes
the effective set for the agents to read; the same input gives byte-identical
output; files the command did not write are never deleted. It checks shape,
ids and files only - overlays may deliberately conflict with other sources
(the conflict scenarios in phase 4B); documents are never cross-checked.
