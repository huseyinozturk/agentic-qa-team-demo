# scenarios/

One sub-folder per scenario: `scenario.yaml` (a named, complete setting of every
knob: clock, backend modes and bugs, integration modes, surface bugs, tracker,
chat, docs and designs overlays), plus `overlays/`. Applied with
`control scenario apply` (see `bugs/README.md` for the flags and modes).

## Source overlays: `designs:` and `docs:`

A scenario can replace or add the Analyst's sources (phase 4A):

```yaml
name: my-scenario
description: ...
clock: "2026-03-16T08:00:00Z"
backend: { modes: [], bugs: [] }
designs: overlays/designs    # .md files; same name replaces a base design, a new name adds a screen
docs: overlays/docs          # .md files; prd.md/api-spec.md/design-notes.md replace, other names add
```

Rules: only `.md` files directly in the overlay folder (no sub-folders, no
symlinks); the path must stay inside the scenario folder. A design overlay
listing testids the app does not have must start with
`Planted: missing-testids` right after the title.

Write the effective sources for the agents with:

```bash
node control/cli.ts sources effective <scenario> --out <dir>
```

See `mock-tools/README.md` for the design file shape and the citation ids.
