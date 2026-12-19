# 15. Core reads host sleep from kernel clocks through `bun:ffi`

Status: accepted 19 December 2026 by ct.

## Context

A laptop with its lid closed cycles through brief dark wakes. Work started in one stalls when the host sleeps again, and its deadline fires on a later wake. Hub's project-sync took two such timeouts as a broken checkout and opened seven false repair tasks in one night. An earlier fix inferred sleep from a gap in a one-second heartbeat. ct rejected that as a threshold that can fall out of alignment, and asked for sleep that is known, not guessed.

## Decision

- **Evidence comes from the kernel.** On macOS, `mach_continuous_time` counts through sleep and `mach_absolute_time` does not. Their difference is the time asleep since boot.
- **A reading is bracketed, never compared raw.** Core reads absolute, continuous, absolute and keeps the bounds `[continuous − last, continuous − first]`, converted from integer ticks. Two readings prove sleep only when the later lower bound exceeds the earlier upper bound. No threshold is involved.
- **`awake(clock, work)` classifies and never interrupts.** Work runs once. A failure becomes `SleptThrough`, carrying the minimum time asleep and the original failure, only with proven sleep. Otherwise the failure stands. Success passes through.
- **Unobservable sleep is an explicit failure.** Other platforms, a clock without evidence, or a failed load raise `SuspensionUnsupported` before the work runs. Core never reports "did not sleep" without evidence.
- **The reader is an optional symbol-keyed member of `Clock`.** `systemClock` loads it lazily, so Core import never depends on it. `ManualClock.suspend(ms)` gives consumers deterministic tests. The counter itself stays private.
- **Core calls libSystem through `bun:ffi`.**

## Why

Back-to-back raw differences of two clocks moved by up to 2.6 µs without sleep: 80,574 of 200,000 readings rose. Bracketed tick readings gave no false proof in 2,000,000. The kernel's sleep total matched an independent `clock_gettime` probe to the millisecond.

[ADR 5](0005-bun-supervisor.md) rejected `bun:ffi` for the supervisor because it is documented as experimental. Here the risk is smaller. Core is already Bun-only through `bun:sqlite`. The binding is three libSystem functions with no callbacks or structs beyond one out-pointer. Any load failure becomes `SuspensionUnsupported`, so a broken binding stops sleep classification, never the lake. An N-API addon would add a native build to every Core consumer for three calls.

Interrupting work on wake was rejected. Sleep breaks network steps but not local ones: a frozen `git merge` resumes intact, while killing it can leave a half-written tree and stale locks.

## Consequences

- Linux returns `SuspensionUnsupported` until a host is available to verify `CLOCK_BOOTTIME − CLOCK_MONOTONIC`.
- A failure that begins and ends inside one dark wake, such as DNS not yet ready, involves no sleep and still counts as a failure.
- A sleep-spanning failure is recorded, not retried. The next scheduled run is the retry.
- A `bun:ffi` regression in a Bun upgrade shows as `SuspensionUnsupported`, not as a crash.
