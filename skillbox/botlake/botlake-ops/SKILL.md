---
name: botlake-ops
description: Use for authoring Botlake CLI ops.
---

# Botlake ops

- Keep default payloads minimal: value agent context and progressively disclose detail.
- Paginate collections that can enumerate more than ~30 items; expose continuation and completeness.
- Use `--show-*` flags to include specific details, for both single-item and paginated results.
- Keep op metadata inline in the `defineOp` call so the op reads as one unit; hoist only `about` and a long primer.
- Keep descriptions, examples and primers short enough to fit in roughly 120 columns; long text there wastes context.
- Wrap longer prose, chiefly `about`, at roughly 120 columns so it reads well in an editor.
  - Prefer an array of whole sentences joined with `.join(" ")`; oxfmt puts each element on its own line.
  - Group short sentences into one element where they read as a unit, and keep each sentence intact.
  - A template literal with manual line breaks also works, but dedent it so source indentation stays out of the output.

## Where text goes

| Field             | Content                                                                 |
| ----------------- | ----------------------------------------------------------------------- |
| `cli.description` | One line for `bl help`: what the command does and the shape it returns. |
| `cli.examples`    | Copy-pasteable invocations with `UPPER_CASE` placeholders.              |
| flag description  | Meaning, default and range, e.g. `Page size (default 20; range 1–100)`. |
| `primer`          | `bl prime OP`, for workers.                                             |
| `about`           | `bl about OP`, for managers.                                            |

Help, flags and examples define each command. `primer` and `about` describe the op as a compositional unit: how its commands fit together into the bigger picture no single command shows. Leave the syntax to help.

### Primer: for workers

Nearly every agent runs `bl prime OP` before using an op, so each primer sentence costs context in every session. Keep it to the loop a worker runs: pick up, act, hand off, move on. For example, a task tracker's primer says how to find ready work, read its brief, claim it, record an outcome and close it, and stops there.

### About: for managers

`about` is the depth an orchestrator reaches for when it plans: edge semantics, structuring large groups, automation such as gates, maintenance, and what results do _not_ prove. Only agents that ask pay for it, so it can run long when the op has that depth. When it doesn't, omit `about` (`bl about OP` falls back to `cli.description`). Avoid splitting a short primer into two halves to fill both fields.

A long `about` may sit in a module-level constant at the top of the file, referenced from `defineOp`:

```ts
const about = [
  "Tasks express work; groups supply shared context; gates evaluate configured probes and record their results.",
  "Dependencies determine readiness, while references only retain connections.",
  "Description is the brief, notes hold conclusions, and optional criteria constrain closure.",
].join(" ");
```

## Example

One op, one discriminated `command` per subcommand. `list` returns previews with a cursor; `show` returns metadata, with prose and history behind `--show-*` flags.

```ts
import {
  defineOp,
  Fault,
  jsonSchema,
  q,
  type Context,
  type Extension,
  type Node,
  type Predicate,
} from "@botlake/core";
import { z } from "zod";

const marker = "example.note";
const text = z.compile(z.string().trim().min(1));
const rawText = z.compile(z.string());
const listSchema = z.strictObject({
  command: z.literal("list"),
  after: text.optional(),
  limit: z.number().int().min(1).max(100).default(20),
  showBody: z.boolean().default(false),
});
const showSchema = z.strictObject({
  command: z.literal("show"),
  id: text,
  showBody: z.boolean().default(false),
  showHistory: z.boolean().default(false),
});
const input = z.compile(z.discriminatedUnion("command", [listSchema, showSchema]));

export function notes(): Extension {
  return {
    name: "notes",
    source: import.meta.url,
    activate(ctx) {
      ctx.register(
        defineOp({
          name: "note",
          input,
          output: jsonSchema,
          jsonSchema: { input, output: jsonSchema },
          // A small, clearly defined op needs no about; bl about falls back to cli.description.
          primer: [
            "Skim with list, then read only the notes you need with show --show-body.",
            "Notes are immutable: record a correction as a new note.",
          ].join(" "),
          cli: {
            description: "Record and read immutable notes",
            examples: [
              "bl note list",
              "bl note list --after NOTE_ID",
              "bl note show NOTE_ID --show-body",
            ],
            commands: {
              list: {
                description:
                  "List oldest-first notes (id, at, preview); continue at nextCursor via --after",
                examples: ["bl note list --limit 50", "bl note list --after NOTE_ID --show-body"],
                flags: {
                  after: {
                    type: "string",
                    description: "Note ID cursor from a prior nextCursor; omit for the first page",
                  },
                  limit: { type: "number", description: "Page size (default 20; range 1–100)" },
                  "show-body": {
                    key: "showBody",
                    type: "boolean",
                    description: "Include the full body instead of a preview (default false)",
                  },
                },
              },
              show: {
                description: "Show one note's metadata; body and history are opt-in",
                examples: [
                  "bl note show NOTE_ID",
                  "bl note show NOTE_ID --show-body --show-history",
                ],
                positionals: [{ name: "id", type: "string", required: true }],
                flags: {
                  "show-body": {
                    key: "showBody",
                    type: "boolean",
                    description: "Include the full body instead of a preview (default false)",
                  },
                  "show-history": {
                    key: "showHistory",
                    type: "boolean",
                    description: "Include edit and archive history (default false)",
                  },
                },
              },
            },
          },
          handler(request) {
            switch (request.command) {
              case "list":
                return listNotes(ctx, request);
              case "show":
                return showNote(ctx, request);
            }
          },
        }),
      );
    },
  };
}

function listNotes(ctx: Context, { after, limit, showBody }: z.infer<typeof listSchema>) {
  const where: [Predicate, ...Predicate[]] = [q.eq(q.attr(marker), true)];
  if (after !== undefined) {
    const cursor = note(ctx, after);
    where.push(
      q.or(
        q.gt("created_at", cursor.created_at),
        q.and(q.eq("created_at", cursor.created_at), q.gt("id", cursor.id)),
      ),
    );
  }
  // Fetch one extra row to learn whether another page exists without counting the collection.
  const records = ctx.graph.list({ where: q.and(...where), limit: limit + 1 });
  const page = records.slice(0, limit);
  return {
    notes: page.map((record) => ({
      id: record.id,
      at: record.created_at,
      ...body(record, showBody),
    })),
    nextCursor: records.length > limit ? (page.at(-1)?.id ?? null) : null,
  };
}

function showNote(ctx: Context, { id, showBody, showHistory }: z.infer<typeof showSchema>) {
  const record = note(ctx, id);
  return {
    id: record.id,
    title: record.title,
    at: record.created_at,
    ...body(record, showBody),
    // Spread opt-in keys so they are absent, not null, when the flag is off.
    ...(showHistory ? { history: record.attributes["example.history"] ?? [] } : {}),
  };
}

function body(record: Node, full: boolean) {
  const value = rawText.parse(record.attributes["example.body"]);
  return full ? { body: value } : { preview: value.slice(0, 120) };
}

function note(ctx: Context, id: string): Node {
  const record = ctx.graph.show(id);
  if (record.attributes[marker] !== true) throw new Fault("note", "Unknown note");
  return record;
}
```

### Variations

- Offset pagination suits small, cheaply counted sets: accept `offset` (default 0), return `{ items, total, nextOffset }` with `nextOffset` null when exhausted.
- When a traversal can stop early (depth limits, unavailable sources), return `complete: false` with the limits that cut it short.
- When one flag only makes sense with another, say so in its description, e.g. `combine with --show-description for their briefs`.
