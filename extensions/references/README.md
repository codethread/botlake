# @botlake/extension-references

A TypeScript library for following source-owned node summaries across independent lakes. Configure one binding, select it explicitly, and inject that same binding into domain extensions. Imports are inert; the library installs one synchronization resource per lake and a JSON-only peer protocol.

```ts
import { agents, agentReferenceProjections } from "@botlake/extension-agents";
import { references } from "@botlake/extension-references";

const shared = references({
  projections: agentReferenceProjections,
});

// Select Identity and Flags too, as required by Agents.
const selected = [shared, agents({ references: shared })];
```

For module-based configuration, export `shared` as the default from a selected `references.ts`. The selected Agents configuration module imports that binding and passes it to its factory. Select the library in both the source and consuming lakes. Generic consumers need only Core; no domain extension is activated by the library.

Follow a run from its owner:

```sh
bl --workspace ui agent follow RUN_ID --from-workspace api
```

`--workspace` before the operation selects where the command runs. `--from-workspace` identifies the owner of an observed run. Agent execution and custody remain at the owner.

Obtain the lake-scoped instance during activation. Call `follow`, `lookup` and `refresh` from registered operation handlers after resource startup; they reject before startup and after shutdown:

```ts
import { defineOp, jsonSchema } from "@botlake/core";
import { z } from "zod";

// Inside the consuming extension's activate(ctx):
const refs = shared.get(ctx);
ctx.register(
  defineOp({
    name: "follow-run",
    input: z.object({ workspace: z.string(), nodeId: z.string() }),
    output: jsonSchema,
    async handler(source, _ctx, request) {
      const node = await refs.follow(source, request.signal, {
        kinds: ["agent/run"],
      });
      return { id: node.id, reference: node.reference };
    },
  }),
);
```

`follow` checks requested projection kinds before importing. `lookup(address, signal)` resolves the workspace route and finds an existing local handle without reading the source; ambiguous retained owners require a local reference ID. `refresh(id, signal)` updates an exact retained handle. `list({ limit, offset, lakeId })` and `status(...)` include `total` and `nextOffset`; null means exhausted. Lists exclude source attributes and perform no remote calls. `forget(id)` removes only the local import and incident edges. An in-flight refresh cannot recreate a forgotten handle. Removing the final reference retires its subscription.

Source classifiers use only owned node fields and attributes. Edge predicates, query parameters and overlapping classifications fail explicitly. An unmatched source kind is null; Agent follows accept only `agent/run`.

Core provenance contains the owner lake UUID, workspace route, source node ID/revision, classification, observation time and current/stale/missing status. Source attributes, descriptions, prompts, histories and results remain remote. Generic updates, supersession and deletion reject references; `forget` removes the local import. Local relationships are not replicated.

Streams subscribe before snapshots, coalesce selected invalidations, and refetch on reconnect. Disconnection and restart make observations stale. Confirmed source deletion retains a missing reference. Source reads are cancellable and bounded; `reconnectMs` defaults to 500 and `requestTimeoutMs` to 5000.

A new database at the same workspace route cannot retarget an existing reference. Following the same source at a moved route preserves its local ID and resumes synchronization. Each UUID identifies one authoritative database; independently modifying database copies is unsupported.
