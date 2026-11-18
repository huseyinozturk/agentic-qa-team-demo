# control/

The control-plane CLI: `control scenario list|apply|reset|status`,
`control clock set|advance|now`, `control tracker effective`,
`control registry validate` and friends. It reads and writes the runtime state
(`.mock-state/`, git-ignored), so the owner can flip any condition with one
command and no rebuild. Filled in phase 1A. Described in
docs/mock-project-brief.md sections 3, 5.1, 5.4 and 10.
