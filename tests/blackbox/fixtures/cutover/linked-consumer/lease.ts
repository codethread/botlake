import { defineOp, Fault, requireValue, sql, type Extension } from "@botlake/core";
import { identityAttributes } from "@botlake/extension-identity";
import { z } from "zod";

const lease = "device";
const slots = 2;
const claim = z.object({ slot: z.number().int(), token: z.string(), holder: z.string() });

// The linked consumer owns slots in SQLite and releases them on the legacy graph event.
export const leases: Extension = {
  name: "lease",
  source: import.meta.url,
  requires: ["identity"],
  activate(ctx) {
    const db = ctx.graph.db;
    const held = db.query(sql`
      SELECT slot, token, holder FROM lease_claims WHERE lease = ? ORDER BY slot
    `);
    const claims = () => claim.array().parse(held.all(lease));
    const release = db.query(sql`DELETE FROM lease_claims WHERE lease = ? AND holder = ?`);
    ctx.subscribe(({ changes }) => {
      for (const change of changes) {
        if (
          change.kind !== "node" ||
          change.after?.state !== "closed" ||
          change.before?.state === "closed"
        )
          continue;
        const holder = change.after.attributes[identityAttributes.id];
        if (
          change.after.attributes[identityAttributes.session] === true &&
          typeof holder === "string"
        )
          release.run(lease, holder);
      }
    });
    ctx.register(
      defineOp({
        name: "lease",
        input: z.discriminatedUnion("command", [
          z.object({ command: z.literal("list") }),
          z.object({ command: z.literal("claim"), reason: z.string().min(1) }),
        ]),
        output: z.union([z.object({ holders: claim.array(), free: z.number() }), claim]),
        handler(input, _context, call) {
          return ctx.graph.atomic(() => {
            const rows = claims();
            switch (input.command) {
              case "list":
                return { holders: rows, free: slots - rows.length };
              case "claim": {
                const holder = requireValue(call.identity, "A lease claim needs an identity");
                const existing = rows.find((row) => row.holder === holder);
                if (existing !== undefined) return existing;
                const slot = Array.from({ length: slots }, (_, index) => index).find(
                  (index) => !rows.some((row) => row.slot === index),
                );
                if (slot === undefined) throw new Fault("lease-held", "No device slots are free");
                const token = crypto.randomUUID();
                db.query(sql`
                  INSERT INTO lease_claims (lease, slot, token, holder, reason, cwd, claimed_at)
                  VALUES (?, ?, ?, ?, ?, ?, ?)
                `).run(lease, slot, token, holder, input.reason, call.cwd, ctx.clock.now());
                return { slot, token, holder };
              }
            }
          });
        },
      }),
    );
  },
};
