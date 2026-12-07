# Sandbox runtime evaluation

## Context

The execution broker needs a jail for Playwright and for spec loading. The
contract from the roadmap (D2) is stricter than the OpenCode jail: a runner
must not read `$HOME`, the auth home, the control directory, the repository,
or another job's temporary directory; it may write only its own temporary
directory, runner output, and standard device nodes; it must not inherit host
credentials in environment variables; and its network must stop at loopback
(no external TCP and no host UNIX sockets). Later work also needs per-shard
read scopes on Day 4 and Linux parity on Day 9.

## Candidate

`@anthropic-ai/sandbox-runtime` (`srt`, currently `0.0.83`) is an open-source
research-preview runtime from Anthropic. On macOS it compiles JSON policy
settings into Seatbelt profiles for `sandbox-exec`. On Linux it uses
`bubblewrap` (`bwrap`), a `socat` UNIX-socket bridge, and seccomp. Its
host-side HTTP and SOCKS5 proxies enforce `allowedDomains` on outbound
requests.

## Comparison with the v2 contract

- **Read model:** `srt` uses a *deny-then-allow* model for reads (`denyRead`
  for broad regions, re-allowing narrow paths via `allowRead`). That is the
  same structural model as our macOS Seatbelt profiles, which start from
  `(allow default)` and deny `$HOME`, the repository, the control folder, and
  shared temp roots before re-allowing explicit subpaths. However, on Linux
  `srt`'s glob `denyRead` patterns are expanded once when a command starts,
  which weakens protection when sibling files appear during concurrent sharded
  runs.
- **Write model:** `srt` uses an *allow-only* (default-deny) model for writes
  (`allowWrite`). That is stricter than our initial Seatbelt profile, which
  only denied specific roots and therefore left user-writable host locations
  outside `$HOME` (such as `/opt/homebrew/` and shared host directories) exposed.
- **Maturity and operational footprint:** `srt` is a `0.0.x` research preview
  with a shifting configuration surface. On Linux it adds external binary
  dependencies (`socat` and `bwrap`) plus an opaque policy compiler between
  our jail contract and the kernel. On macOS our direct Seatbelt profiles in
  `v2/adapters/sandbox.ts` are already small, auditable, and verified by
  kernel-level escape tests. On Linux for Day 9, a rootless container with two
  networks (`--internal` `stack-net` with no route out, plus `agent-net`
  holding only the agent and egress proxy) fits `ubuntu-latest` CI and Colima
  cleanly, alongside a native `bwrap` backend for container-free Linux hosts.

## Decision

Do not adopt `sandbox-runtime` as the Day 9 backend. Keep our direct
`SandboxBackend` interface with native Seatbelt on macOS and native
container-plus-`bwrap` isolation on Linux.

Adopt two proven design choices directly from `srt`:

1. **Default-deny writes now (Day 3):** `buildRunnerSandboxProfile` starts
   from `(deny file-write*)` and allows only `/dev/null`, `/dev/tty`,
   `/dev/dtracehelper`, `/dev/fd/*`, the job's temp folder, and runner output
   directories.
2. **UNIX-socket bridge + host-side egress proxy later (Day 9):** reuse this
   pattern for Linux `bwrap`, where `bwrap --unshare-all` removes networking
   completely and cannot filter outbound hosts by itself.

## Consequences

We own the `SandboxBackend` contract and its escape suite across every
backend. macOS stays dependency-light, transparent, and kernel-enforced with
zero third-party policy compiler. Linux requires implementing and testing the
two-network rootless container backend and the `bwrap` proxy bridge directly
on Day 9.

## Revisit conditions

Reconsider `srt` only if it leaves `0.0.x` research-preview status with a
stable policy schema, enforces Linux read isolation without start-time-only
glob expansion gaps for concurrent shards, and passes the entire v2 jail
contract suite unchanged on both macOS and Linux CI runners.
