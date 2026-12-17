import { q, sql, type Context, type Graph } from "@botlake/core";
import { identityRetentionRequested } from "@botlake/extension-identity";

import { text, workAttributes } from "./node-model.ts";

const notRecorded = { status: "not-recorded" };

/**
 * Give records that predate typed Work their explicit unknown states, once.
 *
 * Only missing attributes are inserted. Writing rows directly keeps each record's revision and
 * update time, which are part of its history and would otherwise all move to the upgrade.
 */
export function migrateUntypedWork(graph: Graph): void {
  const untyped = q.and(
    q.eq(q.attr(workAttributes.item), true),
    q.or(
      q.and(
        q.or(q.eq(q.attr(workAttributes.kind), "task"), q.eq(q.attr(workAttributes.kind), "group")),
        q.missing(q.attr(workAttributes.creator)),
      ),
      // Abandonment history was itself added after the first Work records.
      q.missing(q.attr(workAttributes.abandonments)),
    ),
  );
  graph.db
    .transaction(() => {
      const insert = graph.db.query(sql`
        INSERT OR IGNORE INTO attributes (node_id, key, value, archived) VALUES (?, ?, ?, 0)
      `);
      for (const { id, attributes } of graph.all({ where: untyped, includeArchived: true })) {
        const kind = attributes[workAttributes.kind];
        const added = {
          [workAttributes.abandonments]: [],
          ...(kind === "gate"
            ? {}
            : { [workAttributes.creator]: notRecorded, [workAttributes.resources]: [] }),
          ...(kind === "task" ? { [workAttributes.purpose]: "not-recorded" } : {}),
        };
        for (const [key, value] of Object.entries(added))
          insert.run(id, key, JSON.stringify(value));
      }
    })
    .immediate();
}

/** Credits predating retention requests still link participants, even on archived items. */
export function retainExistingParticipants(ctx: Context): void {
  ctx.graph.atomic(() => {
    const credits = ctx.graph.db.query(sql`
      SELECT DISTINCT credit.atom
      FROM attributes AS record
      CROSS JOIN json_tree(record.value) AS credit
      WHERE record.node_id IN (SELECT node_id FROM attributes WHERE key = ?)
        AND record.key IN (?, ?, ?, ?, ?, ?, ?, ?, ?)
        AND credit.key IN ('by', 'assignee')
        AND credit.type = 'text' AND credit.atom <> ''
    `);
    const names = credits.values(
      workAttributes.item,
      workAttributes.creator,
      workAttributes.delivery,
      workAttributes.acceptance,
      workAttributes.assessment,
      workAttributes.criteria,
      workAttributes.assignments,
      workAttributes.closures,
      workAttributes.reopenings,
      workAttributes.abandonments,
    );
    for (const [name] of names) ctx.emit(identityRetentionRequested, { holder: text.parse(name) });
  });
}
