import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import assert from "node:assert/strict";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
  batchSchema,
  compileQuery,
  Graph,
  nodeSchema,
  predicateSchema,
  q,
  type Patch,
} from "@botlake/core";
import { z } from "zod";

import { native } from "../../packages/core/test/graph-authoring.ts";

const lakeId = "00000000-0000-4000-8000-000000000200";
const sourceId = "00000000-0000-4000-8000-000000000100";
const task = "201-sample-cabin";
const mail = "202-sample-cabin";
const reference = "203-sample-cabin";
const timestamp = "2020-01-01T00:00:00.000Z";

// A caller composes the exact legacy schema objects rather than treating them as validators.
const request = z.object({ where: predicateSchema.optional(), write: batchSchema.optional() });
const decodeRequest = [(input: unknown) => request.parse(input), native.request];
const response = nodeSchema.extend({ selected: z.boolean() });
const selection = {
  op: "and",
  args: [
    { op: "exists", field: { attr: "mail/delivery" } },
    {
      op: "edge",
      direction: "out",
      relation: "mail/about",
      where: {
        op: "not",
        arg: { op: "=", field: "state", value: "active" },
      },
    },
  ],
};

const write = { refs: { mail }, nodes: [{ ref: "mail", title: "  Reopened  " }] };

test("a pre-migration graph keeps its identity, rows, query results and reference authority", async () => {
  const dir = await mkdtemp(join(tmpdir(), "bl-graph-codecs-"));
  try {
    const path = join(dir, "world.db");
    const fixture = new Database(path);
    try {
      const copied = new URL("./fixtures/cutover/", import.meta.url);
      fixture.run(await readFile(new URL("schema.sql", copied), "utf8"));
      fixture.run(await readFile(new URL("linked-consumer.sql", copied), "utf8"));
      fixture
        .query(`
        INSERT INTO nodes VALUES (?, 'Observed task', 'closed', ?, ?, 2)
      `)
        .run(reference, timestamp, timestamp);
      fixture
        .query(`
        INSERT INTO node_references VALUES (?, ?, '/fixture/source', ?, 7, 10, 'current', NULL)
      `)
        .run(reference, sourceId, task);
    } finally {
      fixture.close();
    }

    const graph = new Graph(
      path,
      () => "204-sample-cabin",
      () => 1577836800100,
    );
    try {
      expect(graph.lakeId).toBe(lakeId);
      const authored = { where: selection, write };
      const decoded = request.parse(authored);
      const decodedNative = native.request(authored);
      expect(decodedNative).toEqual(decoded);
      expect(native.encodeRequest(decodedNative)).toEqual(decoded);
      expect(native.request({})).toEqual(request.parse({}));
      expect(decoded.where).toMatchObject({ args: [{ field: { path: [] } }, {}] });
      expect(compileQuery(selection)).toEqual(compileQuery(decodedNative.where));
      const selected = graph.list({ where: decoded.where });
      expect(selected.map(({ id }) => id)).toEqual([mail]);
      expect(graph.list({ where: decodedNative.where })).toEqual(selected);
      const row = graph.show(mail);
      const authoredRow = { ...row, selected: true };
      expect(response.parse(authoredRow)).toEqual(authoredRow);
      expect(native.response(authoredRow)).toEqual(authoredRow);
      expect(() => native.response({ ...authoredRow, reference: undefined })).toThrow();
      expect(row).toMatchObject({
        id: mail,
        title: "linked consumer copied mail",
        state: "active",
        created_at: timestamp,
        updated_at: timestamp,
        revision: 1,
        reference: null,
        attributes: { "mail/delivery": { status: "acknowledged" } },
      });
      expect(graph.edges(mail)).toEqual([
        { from_id: mail, to_id: task, relation: "mail/about", attributes: {} },
      ]);
      const observed = graph.show(reference);
      expect(observed).toMatchObject({
        revision: 3,
        reference: { lakeId: sourceId, revision: 7, status: "stale", kind: null },
      });
      expect(graph.references({ lakeId: sourceId })).toEqual({
        nodes: [observed],
        total: 1,
        nextOffset: null,
      });
      const editReference = {
        write: { refs: { reference }, nodes: [{ ref: "reference", title: "Do not write" }] },
      };
      for (const author of decodeRequest) {
        assert.throws(() => graph.batch(author(editReference).write), {
          name: "Fault",
          code: "reference-read-only",
          details: { id: reference, lakeId: sourceId, workspace: "/fixture/source", nodeId: task },
        });
      }
      expect(graph.show(reference)).toEqual(observed);
      const invalidRefs = { ...write, refs: new Map(Object.entries(write.refs)) };
      expect(batchSchema.safeParse(invalidRefs).success).toBe(false);
      expect(() => graph.batch(invalidRefs)).toThrow();
      expect(graph.show(mail)).toEqual(row);
      expect(graph.count()).toBe(3);

      const max = "ffffffff-ffff-ffff-ffff-ffffffffffff";
      expect(graph.references({ lakeId: max }).nodes).toEqual([]);
      expect(() => graph.references({ lakeId: max.toUpperCase() })).toThrow();
      expect(decoded.write).toEqual({
        ...write,
        nodes: [{ ref: "mail", title: "Reopened" }],
        edges: [],
        burn: [],
      });
      // A Graph author's Patch stays writable. Strict JS inputs ignore symbol metadata,
      // but reject inherited enumerable extra string keys, including on a nested batch patch.
      const batch = decodedNative.write;
      assert.ok(batch !== undefined);
      const patch: Patch | undefined = batch.nodes[0];
      assert.ok(patch !== undefined);
      patch.title = "  Reopened  ";
      const nodeWithExtra = { ...patch, ref: "mail" };
      Object.setPrototypeOf(nodeWithExtra, { extra: true });
      const batchWithExtra = { ...write, nodes: [nodeWithExtra] };
      expect(batchSchema.safeParse(batchWithExtra).success).toBe(false);
      expect(() => graph.batch(batchWithExtra)).toThrow();
      expect(graph.show(mail)).toEqual(row);

      const metadata = Symbol("author metadata");
      const batchWithMetadata = { ...batch, nodes: [{ ...nodeWithExtra, [metadata]: 1 }] };
      expect(decoded.write).toEqual(batchSchema.parse(batchWithMetadata));
      expect(graph.batch(batchWithMetadata).changes).toHaveLength(1);
      expect(graph.show(mail)).toMatchObject({
        title: "Reopened",
        revision: 2,
        updated_at: "2020-01-01T00:00:00.100Z",
      });

      const field = q.attr("mail/delivery");
      assert.ok(typeof field !== "string");
      field.path = ["status"];
      expect(
        graph.list({ where: { op: "=", field, value: "acknowledged" } }).map(({ id }) => id),
      ).toEqual([mail]);

      class Param {
        param = "selected";
      }
      const byId = { op: "=", field: "id", value: new Param() } as const;
      const params = { selected: mail };
      expect(graph.list({ where: byId, params }).map(({ id }) => id)).toEqual([mail]);
      expect(compileQuery(byId, params)).toEqual(compileQuery(predicateSchema.parse(byId), params));

      for (const where of [
        { op: "not", arg: { op: "exists", field: { attr: "flag", extra: true } } },
        { op: "and", args: [] },
        { op: "=", field: "revision", value: Infinity },
      ]) {
        expect(request.safeParse({ where }).success).toBe(false);
        expect(() => native.request({ where })).toThrow();
        expect(() => compileQuery(where)).toThrow();
      }
      const nested = { op: "exists", field: "id" };
      Object.setPrototypeOf(nested, { extra: true });
      const withInherited = { op: "not", arg: nested };
      expect(request.safeParse({ where: withInherited }).success).toBe(false);
      expect(() => compileQuery(withInherited)).toThrow();
      const withMetadata = { op: "not", arg: { ...nested, [metadata]: 1 } };
      expect(compileQuery(withMetadata)).toEqual(compileQuery(predicateSchema.parse(withMetadata)));

      const invalidEdge = {
        write: {
          refs: { mail, reference },
          edges: [
            {
              op: "upsert",
              from: "mail",
              to: "reference",
              relation: "depends-on",
              attributes: { "dependency/reference-kinds": ["task", "task"] },
            },
          ],
        },
      };
      for (const author of decodeRequest) {
        assert.throws(() => graph.batch(author(invalidEdge).write), {
          name: "Fault",
          code: "dependency-reference-kinds",
          details: { attribute: "dependency/reference-kinds" },
        });
      }
      expect(graph.edge(mail, reference, "depends-on")).toBeNull();
    } finally {
      graph.close();
    }
    const reopened = new Graph(path, () => "204-sample-cabin");
    try {
      expect(reopened.lakeId).toBe(lakeId);
      expect(reopened.show(mail)).toMatchObject({ title: "Reopened", revision: 2 });
    } finally {
      reopened.close();
    }
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
