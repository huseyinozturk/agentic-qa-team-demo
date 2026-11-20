# control/

The control-plane CLI: `control scenario list|apply|reset|status`,
`control clock set|advance|now`, `control tracker effective`,
`control registry validate`, `control sources check|effective`,
`control stack start|status|stop` and the `ui` below. It reads and writes the
runtime state (`.mock-state/`, git-ignored), so the owner can flip any
condition with one command and no rebuild. Filled in phase 1A. Described in
docs/mock-project-brief.md sections 3, 5.1, 5.4 and 10.

## The control UI (phase 6A)

```bash
node control/cli.ts ui [--port <n>]    # default 4030; --port 0 picks a free port
```

Serves a local page (`control/ui/index.html`, `app.js`, `style.css`) on
127.0.0.1 only. Its first stdout line is `UI http://127.0.0.1:<port>`; it
stays in the foreground until SIGINT/SIGTERM. A busy port is exit 3. The
owner's own scenarios are saved in `scenarios-local/` (git-ignored, override
`SCENARIOS_LOCAL_DIR`) with no answer key, so they are not scored yet.
Everything the page does goes through the same code as the CLI.

API (JSON; errors are `{ "error", "problems" }` with a 4xx status; every
request that changes something must carry the header `X-Control-UI: 1` and a
local `Host`, else 403 and nothing changes):

| Route | What it does |
|---|---|
| `GET /api/state` | the applied scenario, the clock, the stack state |
| `GET /api/scenarios` | every scenario (repository and custom) with its knobs |
| `GET /api/scenarios/<name>` | the same plus the overlay contents for the editor |
| `POST /api/scenario/apply` | applies a scenario exactly as `control scenario apply` |
| `POST /api/scenario/reset` | as `control scenario reset` |
| `POST /api/clock` | `{ "set": "<iso>" }` or `{ "advance": "<n><m|h|d>" }` |
| `GET /api/registry` | every registry entry plus the allowed integration modes |
| `GET /api/tracker` | the effective tickets at the clock (unredacted, the owner's view) |
| `GET /api/chat` | the effective chat channels, flattened, up to the clock |
| `GET /api/sources` | the effective documents and designs of the applied scenario |
| `POST /api/custom` | saves a custom scenario (validated whole; nothing written on error) |
| `DELETE /api/custom/<name>` | removes a custom scenario (repository or applied: refused) |
| `GET /api/stack` | `{ "running", "services": [{ "name", "up" }] }` |
| `POST /api/stack` | `{ "action": "start" \| "stop" }`, run as the CLI runs it |
