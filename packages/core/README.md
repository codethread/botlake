# @botlake/core

Bun-native lake engine: graph/attributes, atomic mutations and guards, typed unary operations, activation, events, durable wakes and pooled workspace workers. No extension dependencies or default domain commands.

Node IDs are opaque, immutable and lake-local. New nodes use three digits and two words, such as `042-apple-cloud`; allocation retries collisions and never reuses burned IDs. `Graph.lakeId` is a persisted database UUID, independent of workspace names and routes. `Runtime` supplies secure randomness; standalone `Graph` instances take a `nextId` function, such as `() => nodeId(randomInt)` with Node's `crypto.randomInt`. The fixed word list is attributed in [NOTICE](NOTICE).

```ts
import { Runtime, type Extension } from "@botlake/core";

const selected: Extension[] = []; // Import only the extensions this lake needs.
const runtime = new Runtime({ database: "/absolute/workspace/world.db" });
try {
  await runtime.start(selected);
  // Use runtime.graph or runtime.invoke(name, input).
} finally {
  await runtime.stop();
}
```

## Extension authoring

Use `defineExtension` to declare a scoped registrar and call it in `createLake` to select it. Importing the definition starts nothing. Existing extension objects can sit alongside native selections.

```ts
import { createLake, defineExtension } from "@botlake/core";

const registrar = defineExtension({
  name: "registrar",
  source: import.meta.url,
  activate() {},
});
export const lake = createLake({ extensions: [registrar()] });
```

Native `requires: { other }` names the imported definition or legacy binding, not its name as a string. Use `optional(other)` for a native definition that need not be selected. An `options` function checks arguments at selection. Put resource startup in `lake.onStart`, which runs after registration and validation. `lake.onStopping` only revokes work synchronously; put cleanup in scope finalizers. Effect finalizers registered during activation or start run when the lake stops or startup fails, with dependents finalized first. Select native bindings directly unless an R1 configuration wrapper needs to decorate activation. Such a wrapper spreads the selected binding and returns or awaits the original `binding.activate(ctx)` exactly once.

Legacy extensions default-export `{ name, source?, requires?, activate(ctx) }`. Set `source: import.meta.url` in the defining factory to retain package provenance when a consumer selects a local configuration wrapper. Without `source`, the selected module is the origin. `activate` registers operations, queries, guards, subscriptions and resources using the explicit context. Dependencies name other selected extensions; they never auto-activate. Activation follows prerequisite order; duplicate, missing or cyclic selections fail before activation. Resource startup follows registration/validation; failed startup and shutdown dispose started resources.

`botlake lake info [--workspace PATH|NAME]` returns the running lake's loaded configuration snapshot, including the lake's loaded `coreVersion` and core-defined `lakeWireVersion`. Each extension includes its runtime `name` (not its package name), package `description` (`null` when absent), configured `specifier`, resolved `module`, defining `source`, nearest `packageJson` path and its `version`, and package-root `readme` path. Paths are absolute; absent manifests, versions or READMEs are `null`. Lakes on runtime 0.7.4 and earlier omit `version`. Configuration edits appear after restart. `loadWorkspace(path)` exposes the same metadata as `info` alongside `config` and `extensions`.

### Small extensions with the Promise API

Import `defineExtension` from `@botlake/core/promise` to write plain functions and use Standard Schema validators. You don't need to import or install Effect yourself. Select the result in `createLake`, alongside any native or legacy extensions.

```ts
import { defineExtension } from "@botlake/core/promise";
import { z } from "zod";

const echo = defineExtension({
  name: "echo-example",
  source: import.meta.url,
  activate(lake) {
    lake.op({
      name: "echo",
      description: "Echo text",
      args: ["text"],
      input: z.strictObject({ text: z.string().trim() }),
      output: z.string(),
      handler: ({ text }) => text,
    });
  },
});
```

Select `echo()` to run `bl echo TEXT`. From a legacy `defineOp`, move the declaration to `lake.op` inside `activate`, and change `(input, ctx, request)` to `(input, call)`. Use `lake.commands` for subcommands and `call.identity`, `call.env` and `call.signal` for per-request facts. Throw or reject with `Fault` to send a structured refusal. The root `defineOp` is the deprecated R1 compatibility API; existing calls still work.

Core awaits input validation before calling the handler. The handler receives the validator's transformed value, if any. The output validator runs in the **same** direction: the handler returns its input type, and the validator's result goes to the wire. Without `output`, return plain JSON. Schema discovery only publishes sides supplied by a Standard JSON Schema converter.

Native and Promise operations derive a CLI from objects with named `properties`, optional `required`, `title`, `description`, and `additionalProperties: false` or omitted. Empty objects take no arguments. A scalar field declares exactly one of `type` (string, number, integer or boolean), a same-type scalar `enum`, or a scalar `const`. Arrays of those scalars take one JSON argument (`--tags='[]'`). Only the last positional may be optional or an array; use flags for earlier optional fields. Flag fields use letters, digits, underscores and nonleading hyphens, and their flag spellings must be distinct after kebab-case conversion or aliasing. Unsupported shapes fail registration; Promise authors can provide an explicit CLI Command, or either API can use `cli: false`.

For a stream, declare `stream: true` and return an `AsyncIterable` (an async generator works). Core validates each item on demand. Core aborts `call.signal` with the cancellation reason before closing the iterator. `Runtime.stop()` and a supervisor drain delivered to the runner record lake shutdown. If the upstream connection closes before the runner receives the drain, the handler sees disconnect. Pass the signal into I/O and check it again before publishing after a wait. Core can stop waiting and report unfinished cleanup; it cannot stop arbitrary JavaScript.

Use `lake.read(tx => …)` and `lake.write(tx => …)` in place of direct `ctx.graph` access. Both return the body's value synchronously; a throw rolls back a write. Don't return a Promise from a transaction body. Use `lake.onStart(start, stop?)` for resources: `start({ signal })` runs after registration, `signal` aborts when the lake starts stopping, and `stop` is attempted if startup entered `start`. Use `lake.onStopping` only for synchronous revocation.

### Runtime bindings

Use `runtimeExtension({ name, source?, requires?, activate(ctx) })` when other extensions need a typed runtime implementation. The callback registers the extension and returns its public implementation (or a promise); the factory returns `RuntimeExtension<T>`, an ordinary selectable extension with `instance(ctx): T`.

```ts
import { runtimeExtension } from "@botlake/core";

export const records = runtimeExtension({
  name: "records",
  source: import.meta.url,
  activate(ctx) {
    return { count: () => ctx.graph.count() };
  },
});
```

Configuration creates each binding once and passes that same object to consumers. Consumers declare `requires: [records.name]` and resolve `records.instance(ctx)` during activation. Lookup never constructs or activates anything; before successful activation, or when a different same-name binding was selected, it throws. A shared binding produces separate implementations for separate contexts. Importing a binding does not select it or its prerequisites.

The implementation is available after awaited activation, before resource startup. Start background work through `ctx.resource`; binding access does not establish readiness or extend the runtime lifetime. The binding holds executable wiring, not durable records: store runtime facts in the database. Workspace loading preserves the exact selected binding objects. Consumers use their original imports to declare dependencies and resolve instances.

### Operations

Use `isFault(error)` to recognize core faults across separately installed package copies.

Register a unary operation with `lake.op` in `activate`. Core decodes the input with the schema's JSON codec before running the handler and encodes the returned value with the output schema. Omit `output` to return plain JSON. Fail with `Effect.fail(new Fault(code, message, details))`; a throw is a defect, not a refusal.

```ts
import { defineExtension } from "@botlake/core";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

const example = defineExtension({
  name: "example",
  activate(lake) {
    lake.op({
      name: "length",
      description: "Count characters",
      input: Schema.Struct({ text: Schema.Trim }),
      args: ["text"],
      output: Schema.Finite,
      handler: ({ text }) => Effect.succeed(text.length),
    });
  },
});
```

Select `example()` to expose `bl length TEXT`. For subcommands, use `lake.commands({ name, description, commands: { subcommand: { input, description, handler } } })`; JSON callers send `{ "command": "subcommand", ... }`. Core derives argv and help from the encoded fields: list positional fields in `args` and use `flags: { fieldName: "other-spelling" }` to override a flag's kebab-case name. Pass arrays as one JSON argument, such as `--labels '[]'`. `bl schema OP` shows the JSON input and output; optional `about` and `primer` text appears in `bl about OP` and `bl prime OP`. Set `cli: false` on `lake.op` for a JSON-only operation (including non-object inputs). This omits argv and discovery, not access.

For a stream, set `stream: true` on the `lake.op` declaration or the individual `lake.commands` entry. Return an Effect that succeeds with a `Stream`, for example `Effect.succeed(Stream.make(1, 2))`. Core encodes each item with `output` as the caller reads; `bl schema OP` describes the item, not an array. `call.output.text(value)` is for unary results only.

The handler's second parameter, `call`, carries the caller's identity, environment, absolute deadline and request coordinates. The same deadline covers the handler and every item. On interruption, finalizers can read `call.reason` (`deadline`, `disconnect` or `shutdown`). A deadline doesn't wait for finalizers before answering the caller.

Legacy `defineOp` still accepts Standard Schema v1 input/output validators, including async validators. Its `cli` metadata and `jsonSchema` export are independent; omit `cli` for JSON-only use. Legacy handlers receive `Context` and `Invocation`, including `request.signal`. Existing legacy streams and `deadline: "unbounded"` remain supported. See [workspace configuration](../../docs/usage.md#packages-and-extension-selection) to select an extension.

R1 and Promise `peers.resolve` and `peers.call` accept `{ signal, timeoutMs }`, defaulting to a 30-second deadline. Calls retain structured owner faults and close the request on cancellation. `peers.watch(workspace, events, signal)` streams committed notifications; native calls and watches end through Effect interruption instead of a signal; wait for ready before a snapshot and refetch after reconnect. It owns no replay or reconnect policy.

### Durable wakes and transient work

Declare a wake with `defineWake({ name, payload })` and register it in `activate` with `lake.onWake(wake, handler)`. In a synchronous write, call `tx.wakes.schedule(key, at, wake, payload)` with an absolute time in milliseconds. It replaces any scheduled wake at that key and commits with the rest of the transaction. Cancel with `tx.wakes.cancel(key)`. Keep the handler name stable across deployments. A handler failure keeps the wake eligible for retry. Shutdown interrupts a running native wake handler and leaves its pending generation available for redelivery after restart. A persisted payload that no longer parses, whether the schema returns issues or throws, is a terminal failure: Core records it in the wake history, reports it and doesn't retry it.

The root constructor uses Effect Schema: `schedule` takes the schema's Type and stores its JSON encoding. In `@botlake/core/promise`, `defineWake` takes a Standard Schema validator that must run synchronously. Pass its input JSON to `schedule`, which stores that input unchanged; the handler receives the transformed value. Use a wake for work that must survive a restart.

Use `lake.background(label, effect)` for transient native work, or `await lake.background(label, (host) => …)` from a Promise extension. The call admits the work; it doesn't wait for it to finish, and it is refused during registration or once the lake starts stopping, including from `onStopping`. Core reports failures and bounds the wait at shutdown. A native background Effect is interrupted when the lake stops. A Promise background function can't be interrupted: it is told through `host.signal` and Core waits for it.

Use `lake.callback({ label, run, settle })` to run lake-owner code and record its outcome. `run(host)` can use `host.read` and `host.write` without the extension's authority. `settle(tx, outcome)` runs synchronously under the extension's authority and receives either `{ kind: "returned", value }` or `{ kind: "threw", error }`. Disconnecting a caller doesn't cancel admitted callback work. Core never interrupts a callback, in either API, because doing so could lose a result that already happened. Lake shutdown aborts `host.signal` before it interrupts requests, so from then on a captured Host refuses reads and writes, even in a request finalizer. It also releases any caller still waiting with `drained`, and waits for the callback within the shutdown budget. A callback still running when the budget runs out is reported as abandoned. An outcome that arrives after the stop is refused and reported once. A callback that throws `host.signal.reason` has stopped as asked, so nothing is recorded or reported.

`lake.peers` and `lake.processes` use the lake's existing transport. Each capability has one backend for every API: a `peers` or `processes` client passed to `Runtime` takes precedence over `botlakeSocket`. Native calls return Effects that may fail with `PeerFault`; native watches are Streams. Promise calls reject with `Fault`; Promise watches are AsyncIterables. A peer watch delivers `ready` before notifications. Read the snapshot after `ready` and refetch on reconnect; Core doesn't replay writes or reconnect for you.

### Priming

Import `brief` from `@botlake/core` for a short, extension-independent CLI orientation to embed in agent prompts.

Select `priming({ operation: addition })` once to append consumer guidance to CLI-visible operation primers. An addition is a string or synchronous `PrimerCallback(ctx, invocation)`; callbacks run only for `prime OP`, receive that request's normalized caller and invocation coordinates, and may return blank text to add nothing. Author guidance remains first. Unknown, metadata-only and duplicate targets fail at startup, including duplicate priming selections.

### References

`Node.reference` is null for owned nodes; references carry source identity, routing and observed facts outside attributes. `graph.observeReference(source, snapshot)` imports a read-only core summary; null records confirmed absence of an existing reference. `graph.reference(lakeId, nodeId)` finds one import. `graph.references` filters/pages metadata before hydration; `graph.snapshots(ids)` returns owned core summaries and `graph.summaries(ids)` also includes reference provenance. Generic mutations cannot edit reference facts. Reopening the graph invalidates persisted live observations. The opt-in [References extension](../../extensions/references/README.md) owns subscriptions and domain projections.

`graph.forgetReference(id)` deliberately removes a local import; generic burn and batch deletion reject it. A `depends-on` edge can declare `dependencyAttributes.referenceKinds`, a nonempty list of accepted source projection kinds. Generic readiness then requires the reference to be current, closed and match that constraint. The extension that writes the edge supplies the accepted kinds; Core knows no domain kind names.

### Workspace configuration

Read `ctx.env.lake` for the environment captured by `botlake lake start` or replaced by `botlake lake restart --replace-env`, and `ctx.env.bl` inside an operation for the invoking `bl` or lake eval caller's environment. The namespaces stay separate, including overlapping calls and streams; missing keys are `undefined`. Activation has an empty `env.bl`. Crash recovery also keeps the captured environment. Embedded runtimes accept `env` in both the `Runtime` constructor and `invoke` options.

Workspace configuration is an inert `LakeDefinition` exported as `lake` from `.botlake/lake.ts`; `.botlake/package.json` owns its ordinary Bun dependencies. `createLake` preserves the selected extension values and optional `name`. The name defaults to the workspace directory basename. Each standalone lake launches the runner and caller-side evaluator from its own installation, so its lockfile pins core and extension versions independently.

### Executables

`ctx.bin(name, { description, exec: { path, env? } | { command, env? }, build?: { argv, cwd } })` declares an executable. Paths and build directories are absolute; use the extension’s module location to resolve bundled assets. Commands are bare names resolved through the caller’s PATH. `bins list|plan` exposes the registry; Botlake performs builds and local terminal execution. Registration never launches or builds programs. Keep the extension entry point loadable before its bins are built. A build recipe must work from the installed package's own sources and declared dependencies, not an assumed source checkout; callers explicitly use `botlake bin build NAME` before running it.

## Events

Declare typed handles in an extension's `events.ts` with `defineEvent({ name, phase, schema })`, register them during activation with `ctx.registerEvent`, and use `ctx.on` / `ctx.emit`. Transactional handlers are synchronous, return no value and join the current `graph.atomic`; errors roll it back. After-commit observers may be asynchronous; their failures are recorded in `Runtime.errors`. Subscriptions belong to one lake and return an unsubscribe function.

## Attribute mutations

`graph.update(id, { title?, state?, attributes?, expectedRevision? })` applies a merge patch: attribute objects merge recursively, arrays/scalars replace, and null deletes keys.

`graph.setAttributes(id, values, expectedRevision?)` replaces each supplied attribute value verbatim, including objects and nulls; omitted keys remain unchanged. Use it for authored JSON, observations and whole documents. Both methods enforce revisions, guards and immutable keys atomically. `graph.isImmutable(key)` lets publishers reject declared immutable fact keys before applying authored attributes.

## Queries

`q` constructs serializable predicates for `graph.list/all`, named queries and [Botlake eval](#javascript-evaluation). Declarations stay inert; register them inside the selected extension’s `activate`:

```ts
import { q, type NamedQuery } from "@botlake/core";

const open = q.eq("state", "active");
const byOwner = {
  description: "Active nodes with the supplied owner",
  params: ["owner"],
  where: q.and(open, q.eq(q.attr("work/owner"), q.param("owner"))),
} satisfies NamedQuery;

// Inside activate(ctx):
ctx.registerQuery("open-by-owner", byOwner);
```

Builders: `and`, `or`, `not`; `eq`, `ne`, `lt`, `lte`, `gt`, `gte`, `inArray`; `exists`, `missing`; `edgeOut`, `edgeIn`. String fields name node columns; `q.attr(key, ...path)` selects an attribute or nested JSON value. `q.param(name)` binds through `params`; `inArray` accepts a nonempty array or parameter. Edge predicates test the opposite endpoint and cannot contain another edge predicate.

`graph.count({ where, params, ready, limit })` counts matching nodes without hydrating attributes. With a positive safe-integer `limit`, it returns at most that many matches; reaching the limit is a lower bound, not an exact total. Without a limit it counts all matches.

`graph.list({ where, params, ready, limit, offset })` returns nodes ordered by creation time then ID (default limit 100, maximum 10,000; offset defaults to 0). `graph.all` is the explicit unbounded read.

`graph.list/all` omit archived attributes from results unless `includeArchived: true` is supplied. `graph.show(id, { includeArchived })` and `graph.subgraph(id, relation, { includeArchived })` default to full reads, including archived attributes.

Selection ignores archived attributes even with `includeArchived: true`. Attribute comparisons—including negation—require present, non-null values; `missing` includes absent, archived and null paths. Builders produce data, not JavaScript callbacks executed by the lake.

## JavaScript evaluation

`botlake lake eval` exposes `q` and `api.call(OP, INPUT, { identity? })` to a caller-side async function body. A per-call identity overrides the caller's `BL_ACTOR`; omitting it forwards that caller identity. See `botlake lake eval --help` for source forms, bindings, output and security semantics.

The overall deadline includes synchronous loops and all operation calls. Timeout enforcement terminates the evaluator process; completed operations are not rolled back.

### Use a selected extension's service

Name its definition in `requires`, not the result of calling it. Core checks the definition's identity before any extension activates. The consumer gets its declared services in `lake.requires`; `optional(definition)` gives `undefined` only if the lake did not select that provider. When configured modules resolve different copies of a package, the dependency error names the consumer and both installations when their paths are known.

```ts
import { createLake, defineExtension } from "@botlake/core";
import * as Effect from "effect/Effect";

const formatter = defineExtension({
  name: "formatter",
  source: import.meta.url,
  options: (prefix: string) => prefix,
  activate(lake) {
    return { format: (text: string) => Effect.succeed(lake.options + text) };
  },
  promise(service, bridge) {
    return { format: (text: string) => bridge.toPromise(() => service.format(text)) };
  },
});

const consumer = defineExtension({
  name: "formatter-consumer",
  requires: { formatter },
  activate(lake) {
    lake.onStart(lake.requires.formatter.format("ready").pipe(Effect.asVoid));
  },
});

export const lake = createLake({ extensions: [consumer(), formatter("lake: ")] });
```

A Promise consumer declares the same `requires` and receives the provider's Promise face. If all the service methods are synchronous, omit `promise`; both APIs receive the same service. Keep admissions that take a caller's `Tx` synchronous and pass them through unchanged in a mixed face. Use `lake.join(tx, body)` in the provider to write as that provider within the caller's transaction.

The second argument to `promise(service, bridge)` adapts the provider's native methods to Promise. Use `bridge.toPromise` or `bridge.toIterable`. For a stream that acquires a resource, leave `Scope` in its requirements instead of adding `Stream.scoped` or `ensuring` for that cleanup. Core holds and closes the scope, so a refusal can reach the reader before the resource finishes closing. For a Promise callback passed to a native method, use the per-call reverse bridge, so the callback cannot escape its caller:

```ts
// Inside promise(service, bridge); service.map takes an Effect-returning callback.
map: (callback: (value: string, signal: AbortSignal) => Promise<string>) =>
  bridge.toPromise((call) => service.map((value) =>
    call.fromPromise((signal) => callback(value, signal)))),
```

In a native consumer, use `lake.bridge.fromPromise` or `lake.bridge.fromIterable` for a foreign method. They pass the caller's signal. Their second callback parameter is the per-call bridge for adapting a native callback back to the foreign API. Call projected methods from admitted work (such as a handler or `onStart`), not from `activate`. Iterators hold their caller's scope through consumption. Return an iterator from the same caller when ending a read early. Never start or pull async projections inside a graph transaction. Cancellation closes admission to that caller and signals its foreign work; it does not cancel unrelated callers or guarantee foreign JavaScript has stopped.

**R1 compatibility.** An old `RuntimeExtension` can be listed by exact object in `requires`; Core resolves `.instance(ctx)`. A plain legacy extension contributes ordering by name only. To call a custom `.get(ctx)` or another synchronous legacy helper, use `withLegacyContext(lake, (ctx) => helper(ctx))` for the lake's canonical legacy context. Existing consumers can use `selected.instance(ctx)` to get a migrated provider's Promise face. The [compatibility inventory](src/compat-r1.ts) marks the removable adapters. `lake.requires`, `promise:` and the bridge are not R1-only.
