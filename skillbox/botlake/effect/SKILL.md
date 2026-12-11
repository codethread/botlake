---
name: effect
description: Use when writing or reviewing Effect code in Botlake. Gives the one way to do each job, and the review checks that lint, types and tests miss.
---

# Effect in Botlake

- **Writing:** pick each job's way from the table, then run the review checks on your own diff.
- **Reviewing:** answer every check for every Effect file in the diff, reading past the hunk to where a fiber starts and stops. A finding names the sequence that triggers it and what the caller then sees. A check passes once you have ruled its trigger out; report a path you could not trace as not verified.

For Effect itself, read the guidance shipped with the installed version: `cli/botlake/node_modules/effect/AGENTS.md`, which indexes runnable examples in `ai-docs/`. Where it differs from this file, such as barrel imports, this file wins.

## Which API applies

The native authoring API is [decided](../../../docs/engdocs/adr/0011-two-extension-apis.md) but still being built. Judge code by what `packages/core/src/index.ts` exports: until a planned name is there, use the middle column.

|  | Exported today | Planned native API |
| --- | --- | --- |
| Extension | `runtimeExtension` and `defineOp`, with Promise handlers | `defineExtension`, with a scoped Effect `activate` |
| Graph transaction | `graph.atomic`, which throws | `Store.transaction`: a `Fault` becomes a typed `LakeFault`, any other throw stays a defect |
| Wake | `scheduler.register` and `scheduler.schedule` | `Wakes` |
| A caller leaves | The invocation's `signal` aborts | Core interrupts the caller's fiber |

So Effect code today is the supervisor (`cli/botlake`) and the parts of Core that have moved. Running an Effect for a Promise caller, revoking shared work and bounding foreign cleanup are Core's jobs in both columns. If you need one that Core does not offer, raise it as a prerequisite instead of writing it in an extension.

## One way to do each job

In authored files (under `packages`, `extensions`, `plugins` and `.botlake`, but not tests or fixtures) outside `tooling/effect-pending.txt`, lint refuses the direct forms of raw Promises, timers, forks, `Effect.run*`, `Date`, `console`, Zod and barrel imports, and names the replacement. It also wants `concurrency` on a direct `Effect.all` and refuses a literal `"unbounded"`. Types hold unhandled failures. The supervisor is exempt from most of the lint rules, so take the shape of a precedent there, not its imports.

Review holds the rest:

| Job | The one way | Precedent |
| --- | --- | --- |
| Wait that must survive a restart | Persist the attempt and `retry_at` in a row, and schedule a wake from it. `Effect.sleep`, `delay`, `repeat`, `retry` and `Schedule` are for waits a restart may lose. | `extensions/cron/src/index.ts:409` attempt, `:462` retry row, `:440` its wake, scheduled again from the row at each start |
| Decide, then claim | Read, decide and write in one graph transaction with a synchronous body. For state in memory, put no `yield*` between the check and the claim. | `extensions/cron/src/index.ts:132` start, `cli/botlake/src/application/upstream-limit.ts:51` memory |
| Call code that may throw | `Effect.try`, with a typed failure for what the caller can recover from. | `cli/botlake/src/adapters/io.ts:23` `io` |
| Fail | `Data.TaggedError` inside, handled by tag. `Fault` (planned: `LakeFault`) at an op or a shared service. | `cli/botlake/src/ports/lake-transport.ts:31` |
| Call a Promise API | `Effect.tryPromise`, handing its signal to the work. | `cli/botlake/src/adapters/listener.ts:74` |
| Cancel | Interruption. Release what the caller held with `Effect.acquireUseRelease`. | `cli/botlake/src/adapters/jobs.ts:65` |
| Limit a local step | `Effect.timeoutOrElse`. It answers after the step's cleanup, so it is not a caller's deadline: see check 3. A peer call has its own timeout; add no second one. | `cli/botlake/src/entrypoints/client.ts:61` |
| Serialise | `Semaphore.make(1)`. Per key, an `RcMap` of them. | `cli/botlake/src/application/supervisor.ts:110` `startLocks` |
| Run a fixed group | `Effect.all` with `concurrency` set to the group's size. A part that returns stops nothing, so one that must not end fails when it does. | `cli/botlake/src/application/members.ts:537` |
| Run in the background | A `FiberSet` in the owner's scope, with every cause handled inside the fiber. | `cli/botlake/src/application/members.ts:227` `fork` |
| Wait for one result | `Deferred` | `cli/botlake/src/application/supervisor.ts:153` `shutdownDone` |
| Wait for changing state | `SubscriptionRef` holding an immutable value. Take pending work with `getAndSet`; a `get` then a `set` loses what arrives between. | Check 6 |
| Retire or replace work | Publish the reason, then let the work stop itself. | Check 3, and `extensions/references/src/sync.ts:58` `retire` for the order |

## Review checks

Code with the defects in checks 1 to 3 has passed lint, types and every test.

### 1. A caller who leaves stops waiting

Follow each wait a caller can reach, and ask what ends it if the caller aborts there. Look for a signal that reaches only the I/O, and for pending counts that only success clears.

```ts
// Wrong: while the source is offline, an aborted caller waits here for ever.
const refresh = Effect.fnUntraced(function* (id: string, signal: AbortSignal) {
  yield* untilLive;
  return yield* read(id, signal);
});

// Right: interrupting the caller's fiber ends either step and runs the release.
const refresh = (id: string) =>
  Effect.acquireUseRelease(join(id), () => untilLive.pipe(Effect.andThen(read(id))), leave);
```

Where a caller still arrives with an `AbortSignal`, it must interrupt this whole effect. The acquire step cannot be interrupted, so nothing in it may wait on a peer or a state.

### 2. A throw is a failure someone hears

A throw inside a generator is a defect. Types do not show it and `Effect.catch` does not catch it, so a background loop dies while its status stays the same. Find each synchronous call that can throw, graph writes above all, then who hears it. Retry only the refusals you name by code; any other refusal ends the work explicitly. Anything else is a bug: it is reported and reaches the owner, because retrying it for ever only disguises it as an outage.

```ts
// Wrong: if `record` throws, the loop ends with no reconnect and no log.
const attempt = read(route).pipe(Effect.map((snapshot) => graph.atomic(() => record(snapshot))));
const loop = attempt.pipe(Effect.catch(offline), Effect.andThen(pause), Effect.forever);

// Right: the write rolls back. A refusal is retried only if its code is listed, and any other throw stays a defect.
const write = (snapshot: Snapshot) =>
  Effect.try({ try: () => graph.atomic(() => record(snapshot)), catch: (error) => error }).pipe(
    Effect.catch((error) => {
      if (!isFault(error)) return Effect.die(error);
      return Effect.fail(
        retryable.has(error.code)
          ? new RouteLost({ fault: error })
          : new RouteRefused({ fault: error }),
      );
    }),
  );
const loop = read(route).pipe(
  Effect.flatMap(write),
  Effect.catchTag("RouteLost", offline), // shown in status, then retried
  Effect.andThen(pause),
  Effect.forever,
);
// A refusal ends the loop and becomes the route's final state. A defect reaches the owner (check 5).
const follow = own("route", loop.pipe(Effect.catchTag("RouteRefused", refused)));
```

Neither handler runs when the fiber itself is interrupted. Cleanup that must always run goes in `Effect.onExit`, `Effect.ensuring` or a scope.

### 3. Answer first, clean up after

`Fiber.interrupt`, and the `Scope.close` that starts finalization, return only when cleanup has finished. A scope's finalizers run last in, first out unless it was made parallel. On a caller's path, one slow peer then blocks the replacement, and waiters on the old route can still succeed under it.

```ts
// Wrong: nothing after the first line runs until the old fiber has closed its stream.
const replace = Effect.fnUntraced(function* (old: Route, next: Route) {
  yield* Fiber.interrupt(old.fiber);
  yield* SubscriptionRef.set(old.state, { _tag: "Retired", why });
  yield* start(next);
});

// Right: `why` is published first, and nothing here waits for the old work.
const replace = Effect.fnUntraced(function* (old: Route, next: Route) {
  yield* SubscriptionRef.set(old.state, { _tag: "Retired", why });
  yield* start(next);
});
```

Publishing is half of it. Check that:

- every waiter reads the state before it starts work, and fails with the reason. Interruption carries none, so anyone still owed an answer needs a typed failure.
- a waiter's answer does not wait for its own cleanup. A race against the state ends only after the losing side's finalizers.
- `Retired` is final: a late `offline` or `live` does not overwrite it.
- a late write checks that its route is still selected, with nothing yielding between the check and the write. In `extensions/references/src/sync.ts` the request and the route share one signal (`:236`), which is checked after the read (`:244`) and before the synchronous write (`:275`).
- shutdown has the same order: refuse new work and revoke every owner, and only then join.

Deadlines have the same trap. `timeoutOrElse` and `raceFirst` also wait for the loser's finalizers, so a 5 ms timeout over a step with 150 ms of cleanup answers after 150 ms. Core owns a caller's deadline. For a unary call it answers on time and does not wait for the handler (`packages/core/src/runtime/runtime.ts:385` timer, `:404` race). For a stream being read, it reports the deadline only after its `return()` attempt, and if `return()` rejects the iterator may still be open (`:447–454`). The planned API answers streams on time too. Trace when the caller's answer is sent separately from when the work ends.

### 4. A wait that matters is a wake row

Ask what a restart does to each in-memory wait. If the work would be lost or its attempt count reset, it needs a row and a wake.

```ts
// Wrong: a restart forgets the retry and how often it was tried.
send(message).pipe(Effect.retry(Schedule.spaced("10 minutes")));

// Right: the attempt and its wake commit together.
graph.atomic(() => {
  recordAttempt(message.id, { attempt: attempt + 1, retryAt });
  scheduler.schedule(`send/${message.id}`, retryAt, "send/retry", { id: message.id });
});
```

### 5. Background work has one owner and reports its failures

`FiberSet` reports nothing by itself. It keeps the first failure for `FiberSet.join`, so if nobody joins, nobody hears it. Handle the cause inside each fiber, where you still know whose work it was. `join` is not a drain either: `awaitEmpty` is.

```ts
// Wrong: nobody joins `fibers`, so a failed sync is never heard of.
const sync = FiberSet.run(fibers, work);

// Right: the cause is logged with its owner's name, and the owner fails.
const own = (label: string, work: Effect.Effect<void, unknown>) =>
  FiberSet.run(
    fibers,
    work.pipe(
      Effect.catchCause((cause) =>
        Cause.hasInterruptsOnly(cause)
          ? Effect.void
          : Effect.logError(label, cause).pipe(Effect.andThen(failOwner(cause))),
      ),
    ),
  );
```

### 6. A slow reader does not follow `SubscriptionRef.changes`

`changes` queues every update, so slow work runs once for each. Use it to wait, then take the latest value.

```ts
// Wrong: five updates during one refresh cause five more.
SubscriptionRef.changes(due).pipe(Stream.runForEach(refresh));

// Right: they cause one.
SubscriptionRef.changes(due).pipe(
  Stream.takeUntil((ids) => ids.length > 0),
  Stream.runDrain,
  Effect.andThen(SubscriptionRef.getAndSet(due, [])),
  Effect.flatMap(refresh),
  Effect.forever,
);
```

### 7. The signal reaches the work

Lint sees that `tryPromise` takes its signal, not that the signal is used. Interruption abandons a Promise without waiting for it, so unsignalled work carries on unseen.

```ts
// Wrong
Effect.tryPromise({ try: (_signal) => fetch(url), catch: toFault });

// Right
Effect.tryPromise({ try: (signal) => fetch(url, { signal }), catch: toFault });
```

### 8. Core and extensions log through Effect

`process.stdout` and `process.stderr` belong to plugin hooks, whose stdout is their answer.

```ts
// Wrong
sync.pipe(Effect.tapError((error) => Effect.sync(() => process.stderr.write(error.message))));

// Right
sync.pipe(Effect.tapError((error) => Effect.logError("sync failed", error)));
```

### 9. The plain form, where lint can see it

Lint matches direct calls. An alias or a computed name gets round it, whatever the intent.

```ts
// Wrong
const { forkDetach: spawn } = Effect;
const all = Effect["all"];

// Right: the job's way from the table, called directly
Effect.all([watching, refreshing], { concurrency: 2 });
```
