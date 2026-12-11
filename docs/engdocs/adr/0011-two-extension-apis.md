# 11. Extensions have two authoring APIs

Status: accepted 11 December 2026. Not implemented.

## Context

Extensions are written against one Promise-based API. [ADR 10](0010-effect-repo.md) moves Core to Effect, which could force every outside author to write Effect too.

It does not have to. In a prototype, an Effect Core ran the published Cron extension and an operation from Batteries unmodified, through a Promise layer of about 210 lines.

## Decision

- **Effect is the default.** `defineExtension` from `@botlake/core` takes an Effect extension. Every extension we author uses it.
- **Promise is for small extensions.** `defineExtension` from `@botlake/core/promise` takes plain functions. Its authors write no Effect, and can describe data with any library that supports Standard Schema, including Zod.
- **Both run on one runtime.** The Promise API is a layer over the Effect one, not a second engine, and a lake can select extensions of both kinds.
- **Services are shared through explicit bindings.** The lake's configuration creates a binding and gives it to the extension that provides the service and to each one that uses it. Core matches that exact binding within one lake, and refuses to start if it is missing. Either kind of extension can use the other's services, and Core owns the conversion between them.
- **Only the authoring contract changes.** The wire protocol stays at version 1, existing databases still open, and SQLite transactions stay synchronous. Persisted wakes still decide what runs after a restart.
- **The old API goes over two releases.** The first ships both new APIs and keeps the old one working but deprecated. The second removes it, once ct confirms that nothing still uses it.

## Why

Some extensions need only half a dozen lines, and Effect's boilerplate would outweigh them. Two releases let ct's other repos upgrade without an immediate rewrite.

| Rejected | Reason |
| --- | --- |
| An Effect API only | It puts the full boilerplate on the smallest extensions. |
| Using the Promise API for our own small extensions | It would bring back two ways of working inside this repo. |
| Finding a shared service by name or by import | Two extensions can use the same name, and the last one silently wins. An imported instance could be shared between lakes. |
| Removing the old API in the same release as the migration | Every other repo with its own extensions would have to be rewritten before it could upgrade. |

## Consequences

- Botlake has a second public contract to maintain. Until the second release, it has a third.
- No extension of ours will use the Promise API in the end, so daily use will not reveal a break. Diary moves to it first to prove it, then to Effect. After that, a permanent blackbox test covers it.
- Core can stop an Effect extension's work. Promise code that ignores its abort signal keeps running; Core can only stop waiting and report it. Promise authors also lose typed failures. Neither is worse than today.
- A lake that selects only Promise extensions still installs and loads Effect, at the cost given in ADR 10.
- Only simple calls have been run through both new APIs side by side. Sharing services between them, and with extensions on the old API, must be proven before the other extensions migrate.
