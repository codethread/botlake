import {
  attributesSchema,
  jsonSchema,
  batchSchema,
  defineOp,
  Fault,
  q,
  type NamedQuery,
  type Context,
  type Extension,
} from "@botlake/core";
import { z } from "zod";

import { registerAwait } from "./await.ts";
import { registerNode } from "./node.ts";

const coordinationQueries: Record<string, NamedQuery> = {
  "node-closed": {
    description: "Closed node with the supplied id",
    params: ["id"],
    where: q.and(q.eq("id", q.param("id")), q.eq("state", "closed")),
  },
  "node-active": {
    description: "Active node with the supplied id",
    params: ["id"],
    where: q.and(q.eq("id", q.param("id")), q.eq("state", "active")),
  },
  "children-active": {
    description: "Active children of the supplied parent",
    params: ["parent"],
    where: q.and(q.eq("state", "active"), q.edgeIn("parent-of", q.eq("id", q.param("parent")))),
  },
  "blockers-active": {
    description: "Active prerequisites of the supplied node",
    params: ["id"],
    where: q.and(q.eq("state", "active"), q.edgeIn("depends-on", q.eq("id", q.param("id")))),
  },
};

const id = z.compile(z.string().min(1));

const queryInput = z.compile(
  z.strictObject({
    name: id.optional(),
  }),
);

const edgeInput = z.compile(
  z.discriminatedUnion("command", [
    z.strictObject({
      command: z.literal("add"),
      from: id,
      to: id,
      relation: id,
      attributes: attributesSchema.optional(),
    }),
    z.strictObject({ command: z.literal("remove"), from: id, to: id, relation: id }),
    z.strictObject({
      command: z.literal("list"),
      id: id.optional(),
      relation: id.optional(),
      limit: z.number().int().min(1).max(100).default(20),
      offset: z.number().int().nonnegative().default(0),
      lean: z.boolean().default(true),
    }),
  ]),
);

export function batteries(queries: Record<string, NamedQuery> = {}): Extension {
  return {
    name: "batteries",
    source: import.meta.url,
    activate(ctx) {
      for (const [name, query] of [
        ...Object.entries(coordinationQueries),
        ...Object.entries(queries),
      ])
        ctx.registerQuery(name, query);
      registerAwait(ctx);
      registerNode(ctx);
      ctx.register(
        defineOp({
          name: "query",
          input: queryInput,
          output: jsonSchema,
          jsonSchema: { input: queryInput, output: jsonSchema },
          about: [
            "Named queries are registered predicates with parameter names, not materialized results.",
            "Selection runs against current hot graph data.",
          ].join(" "),
          primer:
            "Expand a query with bl query NAME, then select with bl node list/ready --query NAME --params JSON.",
          cli: {
            description: "List query summaries; pass NAME to inspect its predicate",
            examples: ["bl query", "bl query NAME"],
            flags: {},
            positionals: [
              {
                name: "name",
                type: "string",
                description: "Expand one registered query definition",
              },
            ],
          },
          handler: ({ name }) =>
            jsonSchema.parse(
              name === undefined
                ? Object.fromEntries(
                    Object.entries(ctx.queryCatalog()).map(([key, query]) => [
                      key,
                      { description: query.description, params: query.params ?? [] },
                    ]),
                  )
                : (ctx.namedQuery(name) ??
                    (() => {
                      throw new Fault("query", `Unknown query: ${name}`);
                    })()),
            ),
        }),
      );
      ctx.register(
        defineOp({
          name: "batch",
          input: batchSchema,
          output: jsonSchema,
          jsonSchema: { input: batchSchema, output: jsonSchema },
          about: [
            "A batch is one graph transaction. Local refs connect new and existing nodes.",
            "Domain guards still apply, and any failure rolls back every change.",
          ].join(" "),
          primer: [
            "Bind durable ids in refs and name new nodes with local refs.",
            "Supply ordered edge operations and optional expectedRevision values.",
          ].join(" "),
          cli: {
            description: "Apply node and edge mutations atomically",
            examples: ["bl --input @batch.json batch"],
            positionals: [],
            flags: {
              refs: {
                type: "json",
                description: "Local names mapped to existing node IDs (default {})",
              },
              nodes: { type: "json", description: "Node patches with local refs (default [])" },
              edges: {
                type: "json",
                description: "Ordered upsert/remove edge operations (default [])",
              },
              burn: { type: "json", description: "Local refs to delete atomically (default [])" },
            },
          },
          handler: (input) => jsonSchema.parse(ctx.graph.batch(input)),
        }),
      );
      ctx.register(
        defineOp({
          name: "edge",
          input: edgeInput,
          output: jsonSchema,
          jsonSchema: { input: edgeInput, output: jsonSchema },
          about: [
            "Edges are directed, named relationships with optional attributes.",
            "Declared acyclic relations reject cycles, and serves allows one target per source.",
            "Domain extensions may impose additional guards.",
          ].join(" "),
          primer: [
            "Add relationships with bl edge add FROM TO RELATION, then confirm them with bl edge list ID.",
            "Edges point from source to target: depends-on from dependent to prerequisite, parent-of from parent to child.",
          ].join(" "),
          cli: {
            description: "Add, remove or inspect named graph edges",
            examples: ["bl edge add TASK_ID PREREQUISITE_ID depends-on", "bl edge list ID"],
            commands: {
              add: {
                description: "Upsert an edge and return its stored record",
                positionals: [
                  { name: "from", type: "string", required: true },
                  { name: "to", type: "string", required: true },
                  { name: "relation", type: "string", required: true },
                ],
                flags: {
                  attributes: { type: "json", description: "Edge attribute object (default {})" },
                },
              },
              remove: {
                description:
                  "Remove an exact edge and return its stored pre-delete record; fails if absent",
                positionals: [
                  { name: "from", type: "string", required: true },
                  { name: "to", type: "string", required: true },
                  { name: "relation", type: "string", required: true },
                ],
              },
              list: {
                description:
                  "List edge summaries, total and nextOffset (null when exhausted); pages are live, not snapshots",
                examples: ["bl edge list ID --limit 20"],
                positionals: [
                  {
                    name: "id",
                    type: "string",
                    description: "Incident node; omitted lists all edges",
                  },
                ],
                flags: {
                  relation: { type: "string", description: "Filter by exact relation" },
                  limit: { type: "number", description: "Page size (default 20; 1–100)" },
                  offset: { type: "number", description: "Continue at nextOffset (default 0)" },
                  lean: {
                    type: "boolean",
                    description: "Summaries by default; --lean=false includes attributes",
                  },
                },
              },
            },
          },
          handler: (input) => jsonSchema.parse(edgeCommand(ctx, input)),
        }),
      );
    },
  };
}

export default batteries();

// -- Private helpers --

function edgeCommand(ctx: Context, input: z.infer<typeof edgeInput>) {
  switch (input.command) {
    case "add":
      return ctx.graph.connect(input.from, input.to, input.relation, input.attributes);
    case "remove":
      return ctx.graph.disconnect(input.from, input.to, input.relation);
    case "list": {
      const edges = ctx.graph.edges(input.id, input.relation);
      return {
        edges: edges
          .slice(input.offset, input.offset + input.limit)
          .map((edge) =>
            input.lean
              ? { from_id: edge.from_id, to_id: edge.to_id, relation: edge.relation }
              : edge,
          ),
        total: edges.length,
        nextOffset: input.offset + input.limit < edges.length ? input.offset + input.limit : null,
      };
    }
  }
}
