# 3. One process per lake; pools are opt-in

Status: standalone lakes accepted and implemented 10 November 2026. Pools are accepted in principle and not implemented.

## Context

Lakes first ran as Workers inside one shared Bun process. On 10 November 2026 each lake moved to its own process, so a process failure reaches one lake only. Both topologies were measured with 24 disposable packed lakes on real SQLite: 20 transactions of 100,000 updates in one lake while probing siblings and restarting another member.

| Measurement                              | Standalone processes | Shared-process Workers |
| ---------------------------------------- | -------------------: | ---------------------: |
| Total member RSS                         |           1341.6 MiB |              487.1 MiB |
| RSS per member                           |      median 63.3 MiB |   incremental 18.8 MiB |
| Total serial startup                     |            1582.7 ms |              1064.0 ms |
| Member startup, median / p95             |       62.1 / 89.4 ms |         43.7 / 47.7 ms |
| Sibling latency under load, median / p95 |       1.56 / 3.24 ms |         1.78 / 4.09 ms |
| Member restart under load                |              66.2 ms |                46.1 ms |
| Process failure reaches                  |             one lake |           every member |

The RSS figures are directional. The standalone total sums per-process RSS and may count shared pages more than once; the shared figure is one process, and its per-member value subtracts the host baseline. The shared-process column predates the cutover and cannot be reproduced. `bun scripts/benchmark.ts 24` regenerates the [standalone report](../standalone-benchmark.json).

## Decision

Standalone is the default and the semantic reference. A pool is an optional deployment optimization: it changes fault and isolation properties, never lake behaviour or the invocation protocol.

A pool is one pinned runner artifact in one Bun process, with one Worker per member, under this contract:

- **Admission:** a lake joins only when its configuration names the pool, its runner and Bun version match the pool's exact artifact identity (package version plus lockfile integrity, not semver compatibility), every selected extension resolves from that artifact, and its database path is distinct. No pool selection means standalone.
- **Environment:** the pool has one immutable launch environment and a fixed working directory. Members read `ctx.env.lake`, `ctx.env.bl` and the invocation `cwd`. Changing the environment or artifact restarts the whole pool.
- **Member lifecycle:** each member keeps the standalone lifecycle state machine with its own database lease, generation, admission lock and runtime. A call is sent once; pooling adds no replay, and an old generation's result never reaches its replacement.
- **Restart:** the pool drains a member and proves its Worker exited before building the replacement. Unproven termination escalates to a whole-pool restart.
- **Failure:** a member's startup failure or Worker exit affects that member only. A pool process crash, out-of-memory kill or native fault takes down every member; the supervisor removes all their routes, reacquires each lease and starts a fresh pool.

## Why

Pooling may cut memory and startup time. It pays for that with a larger failure domain and stricter artifact and environment constraints, so it must be chosen per lake. Workers isolate JavaScript heaps and event loops; they share memory accounting, file-descriptor limits, environment, working directory, signals, native-library state and process fate.

## Consequences

- Keep these standalone: high-risk native extensions, untrusted configuration, lakes that need their own ambient state, and lakes that must survive a sibling's process failure.
- Pooled configuration and extensions must leave process globals alone: no `process.chdir`, `process.env` mutation, process-wide handlers, global patching or reliance on process exit for cleanup. This is a declared property that Botlake cannot fully inspect.
- Before implementing, measure both topologies again, including a noncooperative Worker that forces escalation and a deliberate pool-process kill that proves all routes and leases recover together.
