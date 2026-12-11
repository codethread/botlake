import type { SQLQueryBindings } from "bun:sqlite";

import * as Effect from "effect/Effect";
import * as Function from "effect/Function";
import * as Schema from "effect/Schema";
import { match, P } from "ts-pattern";

import { graphStruct } from "./graph-struct.ts";
import { jsonSchema, Fault, type Json } from "./json.ts";
import { sql } from "./sql.ts";

const column = Schema.Literals(["id", "title", "state", "created_at", "updated_at", "revision"]);
const attribute = Schema.Struct({
  attr: Schema.mutableKey(Schema.NonEmptyString),
  path: Schema.mutableKey(
    Schema.mutable(Schema.Array(Schema.NonEmptyString)).pipe(
      Schema.withDecodingDefault(Effect.sync(() => [])),
    ),
  ),
});
const fieldSchema = Schema.Union([column, attribute]);

type PredicateInput =
  | { op: "and" | "or"; args: PredicateInput[] }
  | { op: "not"; arg: PredicateInput }
  | { op: "exists" | "missing"; field: typeof fieldSchema.Encoded }
  | {
      op: "=" | "!=" | "<" | "<=" | ">" | ">=" | "in";
      field: typeof fieldSchema.Encoded;
      value: Json;
    }
  | { op: "edge"; direction: "in" | "out"; relation: string; where?: PredicateInput | undefined };

export const predicateSchema = makePredicateSchema(false);
export const namedQuerySchema = namedQuery(predicateSchema);

const graphPredicate = makePredicateSchema(true);
const strict = { onExcessProperty: "error", errors: "all" } as const;
const decodePredicate = Schema.decodeUnknownSync(graphPredicate, strict);
const decodeParameterName = Schema.decodeUnknownSync(Schema.String);
export const decodeNamedQuery = Schema.decodeUnknownSync(
  graphStruct(namedQuery(graphPredicate)),
  strict,
);

export const q = {
  attr(attr: string, ...path: string[]): Field {
    return { attr, path };
  },

  param(param: string): QueryParameter {
    return { param };
  },

  and(...args: [Predicate, ...Predicate[]]): Predicate {
    return { op: "and", args };
  },

  or(...args: [Predicate, ...Predicate[]]): Predicate {
    return { op: "or", args };
  },

  not(arg: Predicate): Predicate {
    return { op: "not", arg };
  },

  exists(field: Field): Predicate {
    return { op: "exists", field };
  },

  missing(field: Field): Predicate {
    return { op: "missing", field };
  },

  eq(field: Field, value: Json | QueryParameter): Predicate {
    return { op: "=", field, value };
  },

  ne(field: Field, value: Json | QueryParameter): Predicate {
    return { op: "!=", field, value };
  },

  lt(field: Field, value: Json | QueryParameter): Predicate {
    return { op: "<", field, value };
  },

  lte(field: Field, value: Json | QueryParameter): Predicate {
    return { op: "<=", field, value };
  },

  gt(field: Field, value: Json | QueryParameter): Predicate {
    return { op: ">", field, value };
  },

  gte(field: Field, value: Json | QueryParameter): Predicate {
    return { op: ">=", field, value };
  },

  inArray(field: Field, value: readonly Json[] | QueryParameter): Predicate {
    return { op: "in", field, value: "param" in value ? value : [...value] };
  },

  edgeOut(relation: string, where?: Predicate): Predicate {
    return { op: "edge", direction: "out", relation, ...(where === undefined ? {} : { where }) };
  },

  edgeIn(relation: string, where?: Predicate): Predicate {
    return { op: "edge", direction: "in", relation, ...(where === undefined ? {} : { where }) };
  },
};

export type Field = typeof fieldSchema.Type;

export interface QueryParameter {
  /** Name resolved from the query's supplied parameter values. */
  param: string;
}

export type Predicate =
  | { op: "and" | "or"; args: Predicate[] }
  | { op: "not"; arg: Predicate }
  | { op: "exists"; field: Field }
  | { op: "missing"; field: Field }
  | {
      op: "=" | "!=" | "<" | "<=" | ">" | ">=" | "in";
      field: Field;
      value: Json | { param: string };
    }
  | { op: "edge"; direction: "in" | "out"; relation: string; where?: Predicate | undefined };

export interface NamedQuery {
  where: Predicate;
  params?: string[] | undefined;
  description: string;
}

export function compileQuery(
  input: unknown,
  params: Record<string, Json> = {},
): { sql: string; bindings: SQLQueryBindings[] } {
  const bindings: SQLQueryBindings[] = [];
  let counter = 0;
  function bind(value: Json): string {
    bindings.push(
      typeof value === "object" && value !== null
        ? JSON.stringify(value)
        : typeof value === "boolean"
          ? Number(value)
          : value,
    );
    return sql`?`;
  }
  function negate(expression: string, negated: boolean): string {
    return negated ? sql`(NOT (${expression}))` : expression;
  }
  function visit(predicate: Predicate, alias: string, inEdge: boolean, negated = false): string {
    return match(predicate)
      .returnType<string>()
      .with(
        { op: P.union("and", "or") },
        (node) =>
          sql`(${node.args
            .map((arg) => visit(arg, alias, inEdge, negated))
            .join((node.op === "and") !== negated ? sql` AND ` : sql` OR `)})`,
      )
      .with({ op: "not" }, ({ arg }) => visit(arg, alias, inEdge, !negated))
      .with({ op: "edge" }, (node) => {
        if (inEdge) throw new Fault("query", "Nested edge predicates are not supported");
        const edge = `e${++counter}`;
        const endpoint = `s${counter}`;
        const from = node.direction === "out" ? "from_id" : "to_id";
        const to = node.direction === "out" ? "to_id" : "from_id";
        const rel = bind(node.relation);
        const where = node.where === undefined ? sql`1` : visit(node.where, endpoint, true);
        return negate(
          sql`EXISTS (
            SELECT 1
            FROM edges ${edge}
            JOIN nodes ${endpoint} ON ${endpoint}.id = ${edge}.${to}
            WHERE ${edge}.${from} = ${alias}.id
              AND ${edge}.relation = ${rel}
              AND ${where}
          )`,
          negated,
        );
      })
      .with({ op: P.union("exists", "missing", "=", "!=", "<", "<=", ">", ">=", "in") }, (node) => {
        let prefix = "";
        let suffix = "";
        let expression: string;
        if (typeof node.field === "string") expression = sql`${alias}.${node.field}`;
        else {
          const attr = `a${++counter}`;
          const key = bind(node.field.attr);
          const path = bind(
            `$${node.field.path.map((part) => `.${JSON.stringify(part)}`).join("")}`,
          );
          expression = sql`json_extract(${attr}.value, ${path})`;
          prefix = sql`EXISTS (
            SELECT 1
            FROM attributes ${attr}
            WHERE ${attr}.node_id = ${alias}.id
              AND ${attr}.archived = 0
              AND ${attr}.key = ${key}
              AND `;
          suffix = sql`)`;
        }
        if (node.op === "exists" || node.op === "missing") {
          const exists = sql`${prefix}${expression} IS NOT NULL${suffix}`;
          return negate(exists, (node.op === "missing") !== negated);
        }
        let value = node.value;
        if (
          typeof value === "object" &&
          value !== null &&
          !Array.isArray(value) &&
          "param" in value
        ) {
          const name = decodeParameterName(value.param);
          const resolved = params[name];
          if (resolved === undefined) throw new Fault("query", `Missing query parameter: ${name}`);
          value = resolved;
        }
        if (node.op === "in") {
          if (!Array.isArray(value) || value.length === 0)
            throw new Fault("query", "in requires a nonempty array");
          const placeholders = value.map((entry) => bind(entry)).join(", ");
          const comparison = sql`${expression} IN (${placeholders})`;
          return sql`${prefix}${negate(comparison, negated)}${suffix}`;
        }
        const comparison = sql`${expression} ${node.op === "!=" ? "<>" : node.op} ${bind(value)}`;
        return sql`${prefix}${negate(comparison, negated)}${suffix}`;
      })
      .exhaustive();
  }
  return { sql: visit(decodePredicate(input), "s", false), bindings };
}

function makePredicateSchema(graphKeys: boolean): Schema.Codec<Predicate, PredicateInput> {
  const struct: typeof graphStruct = graphKeys ? graphStruct : Function.identity;
  const field = graphKeys ? Schema.Union([column, graphStruct(attribute)]) : fieldSchema;
  const schema: Schema.Codec<Predicate, PredicateInput> = Schema.suspend(() =>
    Schema.Union([
      struct(
        Schema.Struct({
          op: Schema.Literals(["and", "or"]),
          args: Schema.mutable(Schema.Array(schema)).check(Schema.isMinLength(1)),
        }),
      ),
      struct(Schema.Struct({ op: Schema.Literal("not"), arg: schema })),
      struct(Schema.Struct({ op: Schema.Literals(["exists", "missing"]), field })),
      struct(
        Schema.Struct({
          op: Schema.Literals(["=", "!=", "<", "<=", ">", ">=", "in"]),
          field,
          // Parameter objects are JSON too; their name is checked when the query binds them.
          value: Schema.Union([
            jsonSchema,
            struct(Schema.Struct({ param: Schema.NonEmptyString })),
          ]),
        }),
      ),
      struct(
        Schema.Struct({
          op: Schema.Literal("edge"),
          direction: Schema.Literals(["in", "out"]),
          relation: Schema.NonEmptyString,
          where: Schema.optional(schema),
        }),
      ),
    ]),
  ).annotate({ identifier: "Predicate" });
  return schema;
}

function namedQuery(where: Schema.Codec<Predicate, PredicateInput>) {
  return Schema.Struct({
    where,
    params: Schema.optional(Schema.mutable(Schema.Array(Schema.NonEmptyString))),
    description: Schema.NonEmptyString,
  });
}
