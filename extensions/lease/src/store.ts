import { sql, type ReadTx, type Tx } from "@botlake/core";
import * as DateTime from "effect/DateTime";
import * as Schema from "effect/Schema";

const historyLimit = 200;
const recentLimit = 20;

const claimFields = {
  lease: Schema.String,
  slot: Schema.Int,
  token: Schema.String,
  holder: Schema.String,
  reason: Schema.String,
  cwd: Schema.String,
};
export const claimOutput = Schema.Struct({ ...claimFields, claimedAt: Schema.String });
export const eventOutput = Schema.Struct({
  at: Schema.String,
  event: Schema.Literals(["claim", "release", "terminate", "session-end"]),
  lease: Schema.String,
  slot: Schema.Int,
  holder: Schema.String,
  actor: Schema.String,
  reason: Schema.String,
  token: Schema.String,
});

const decodeClaim = Schema.decodeUnknownSync(
  Schema.Struct({ ...claimFields, claimed_at: Schema.Int }),
);
const decodeEvent = Schema.decodeUnknownSync(
  eventOutput.mapFields((fields) => ({
    ...fields,
    at: Schema.Int,
  })),
);
const decodeHolder = Schema.decodeUnknownSync(Schema.Struct({ holder: Schema.String }));

type Claim = typeof claimOutput.Type;
type LeaseEvent = typeof eventOutput.Type;

export function initialize(tx: Tx): void {
  tx.db.run(sql`
    CREATE TABLE IF NOT EXISTS lease_claims (
      lease TEXT NOT NULL,
      slot INTEGER NOT NULL,
      token TEXT NOT NULL UNIQUE,
      holder TEXT NOT NULL,
      reason TEXT NOT NULL,
      cwd TEXT NOT NULL,
      claimed_at INTEGER NOT NULL,
      PRIMARY KEY (lease, slot)
    )
  `);
  tx.db.run(sql`
    CREATE TABLE IF NOT EXISTS lease_history (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      at INTEGER NOT NULL,
      event TEXT NOT NULL,
      lease TEXT NOT NULL,
      slot INTEGER NOT NULL,
      holder TEXT NOT NULL,
      actor TEXT NOT NULL,
      reason TEXT NOT NULL,
      token TEXT NOT NULL
    )
  `);
}

/** Current claims in slot order. */
export function claims(tx: ReadTx, lease: string): Claim[] {
  return tx.db
    .query(sql`
      SELECT * FROM lease_claims WHERE lease = ? ORDER BY slot
    `)
    .all(lease)
    .map((row) => toClaim(row));
}

export function claimsBy(tx: ReadTx, holder: string): Claim[] {
  return tx.db
    .query(sql`
      SELECT * FROM lease_claims WHERE holder = ? ORDER BY lease, slot
    `)
    .all(holder)
    .map((row) => toClaim(row));
}

export function holders(tx: ReadTx): string[] {
  return tx.db
    .query(sql`SELECT DISTINCT holder FROM lease_claims`)
    .all()
    .map((row) => decodeHolder(row).holder);
}

export function byToken(tx: ReadTx, token: string): Claim | undefined {
  const row = tx.db.query(sql`SELECT * FROM lease_claims WHERE token = ?`).get(token);
  return row === null ? undefined : toClaim(row);
}

export function ending(tx: ReadTx, token: string): LeaseEvent | null {
  const row = tx.db
    .query(sql`
      SELECT * FROM lease_history
      WHERE token = ? AND event != 'claim'
      ORDER BY id DESC LIMIT 1
    `)
    .get(token);
  return row === null ? null : toEvent(row);
}

export function history(tx: ReadTx, lease: string): LeaseEvent[] {
  return tx.db
    .query(sql`
      SELECT * FROM lease_history WHERE lease = ? ORDER BY id DESC LIMIT ?
    `)
    .all(lease, recentLimit)
    .map((row) => toEvent(row));
}

export function insert(tx: Tx, claim: Omit<Claim, "claimedAt">): Claim {
  tx.db
    .query(sql`
      INSERT INTO lease_claims (lease, slot, token, holder, reason, cwd, claimed_at)
      VALUES (?, ?, ?, ?, ?, ?, ?)
    `)
    .run(claim.lease, claim.slot, claim.token, claim.holder, claim.reason, claim.cwd, tx.now);
  record(tx, claim, "claim", claim.holder, claim.reason);
  return { ...claim, claimedAt: iso(tx.now) };
}

export function end(
  tx: Tx,
  claim: Claim,
  event: Exclude<LeaseEvent["event"], "claim">,
  actor: string,
  reason: string,
): void {
  tx.db.query(sql`DELETE FROM lease_claims WHERE token = ?`).run(claim.token);
  record(tx, claim, event, actor, reason);
}

export function endSession(tx: Tx, holder: string): void {
  for (const claim of claimsBy(tx, holder))
    end(tx, claim, "session-end", holder, "native session ended");
}

// -- Private helpers --

function record(
  tx: Tx,
  claim: Omit<Claim, "claimedAt">,
  event: LeaseEvent["event"],
  actor: string,
  reason: string,
): void {
  tx.db
    .query(sql`
      INSERT INTO lease_history (at, event, lease, slot, holder, actor, reason, token)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?)
    `)
    .run(tx.now, event, claim.lease, claim.slot, claim.holder, actor, reason, claim.token);
  tx.db
    .query(sql`
      DELETE FROM lease_history
      WHERE id <= (SELECT max(id) FROM lease_history) - ?
    `)
    .run(historyLimit);
}

function toClaim(row: unknown): Claim {
  const { claimed_at, ...claim } = decodeClaim(row);
  return { ...claim, claimedAt: iso(claimed_at) };
}

function toEvent(row: unknown): LeaseEvent {
  const event = decodeEvent(row);
  return { ...event, at: iso(event.at) };
}

function iso(ms: number): string {
  return DateTime.formatIso(DateTime.makeUnsafe(ms));
}
