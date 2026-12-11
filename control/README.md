# control/

The control-plane CLI: `control scenario list|path <name>|apply|reset|status`,
`control clock set|advance|now`, `control tracker validate|effective`,
`control registry validate`, `control sources check|effective`,
`control expected check <name>|--all` and `control stack start|status|stop`. It
reads and writes the runtime state (`.mock-state/`, git-ignored), so the owner
can flip any condition with one command and no rebuild. `scenario path <name>`
prints the folder a scenario lives in (repository first, then the owner's custom
folder), which is how every tool finds a scenario's files, answer keys included.

The modules behind the CLI are `lib.ts` (state and paths), `scenario.ts`
(validation and apply), `tracker.ts` and `chat.ts` (the effective view at the
clock), `sources.ts` (the effective documents and designs), `expected.ts` (the
answer-key checks) and `stack.ts` (build, start, status, stop). `cli.ts` only
parses arguments and calls them, so a shell script and a person get the same
behaviour.

Answer keys live beside their scenario (`scenarios-local/<name>/expected.yaml`
for the owner's own); scenario folders are described in `scenarios/README.md`.
