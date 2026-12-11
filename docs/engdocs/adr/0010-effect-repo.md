# 10. Botlake is an Effect repo

Status: accepted 11 December 2026. Not implemented.

## Context

The [supervisor](0005-bun-supervisor.md) is built on Effect, with lint rules that hold its patterns. Core, the extensions and the plugins use Promises and Zod, so the repo has two styles of asynchronous code.

An experiment compared three options: plain Promises outside the supervisor, Effect hidden inside extensions, and Effect throughout. It recommended plain Promises. Rules and lint kept independent rewrites about equally consistent with or without Effect, though that test did not cover an Effect Core. Core's own code gained little. The clearest gain was cancellation, which Effect passes on without extra code.

## Decision

- **Everything we author uses Effect and Effect Schema:** Core, the extensions, and the plugins where possible. An exception is named and has a reason. The first is one Paseo plugin file that keeps Zod, because Paseo's SDK accepts nothing else there.
- **Scripts and tests stay plain Bun TypeScript with Zod.** Tests change only where Effect or a changed contract requires it.
- **There is one way to do each job, held by lint and types.** New files follow the strict rules from the start. Existing files are listed as exceptions, and the list only shrinks.
- **The same applies to tooling:** one Bun workspace, one lockfile and one command per check, each covering the whole repo.

Outside authors are not required to write Effect. [ADR 11](0011-two-extension-apis.md) covers what they use.

## Why

ct chose consistency over the simpler option, accepting the experiment's point that plain code is simpler. One clear way to do things leaves fewer decisions to make when anyone writes something new. The choice does not rest on a measured gain from Effect.

| Rejected | Reason |
| --- | --- |
| Plain Promises outside the supervisor | The experiment's recommendation, and simpler. ct wants one Effect repo. |
| Effect inside extensions, behind Promise contracts | It keeps two sets of rules for good. In the experiment, the one rewrite that broke in normal use was of this kind, and it broke where Effect met Promises. |
| Zod beside Effect Schema in our own code | It keeps two ways to describe the same data. |
| Converting scripts and tests as well | ct asked for minimal change there. |

## Consequences

- Each lake starts about 14 ms later and uses about 8 MB more memory. This was measured on one macOS arm64 host with this repo's 16 extensions, which took 83 ms and 61 MB without Effect. It assumes importing only the modules needed; importing all of Effect cost about 39 ms and 20 MB, so lint must refuse that.
- Effect adds about 74 MB to an npm install.
- An extension converts as a whole, because its activation is a single Effect. The modules behind a large one can move earlier, but its activation switches once.
- Lint and types hold the pattern, not the behaviour. In the experiment, an Effect rewrite passed lint and its tests with defects in cancellation, failure handling and shutdown. Those areas still need review and tests of their own.
