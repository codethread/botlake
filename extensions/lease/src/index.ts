import { defineExtension, Fault, q, type ReadTx } from "@botlake/core";
import identityExtension, {
  identityAttributes,
  identitySessionEnded,
  identityRetentionRequested,
} from "@botlake/extension-identity";
import * as Schema from "effect/Schema";

import * as store from "./store.ts";

const usage =
  'Claim before using a resource: bl lease claim NAME "purpose, task TASK_ID". Release when done: bl lease release NAME "outcome". A held lease belongs to its holder; mail them before asking a coordinator to terminate. See bl prime lease.';
const text = Schema.Trim.check(Schema.isMinLength(1));
const definitionsSchema = Schema.Record(
  Schema.Trimmed.check(Schema.isMinLength(1)),
  Schema.Struct({ description: text, slots: Schema.Int.check(Schema.isGreaterThan(0)) }),
);
const parseDefinitions = Schema.decodeUnknownSync(definitionsSchema, { onExcessProperty: "error" });
const nameInput = Schema.Struct({ name: text });
const leaseOutput = Schema.Struct({
  name: Schema.String,
  description: Schema.String,
  slots: Schema.Int,
  free: Schema.Int,
  holders: Schema.Array(store.claimOutput),
});

/** Declare the lake's resources and how many sessions may use each at once. */
export const leases = defineExtension({
  name: "lease",
  source: import.meta.url,
  requires: { identity: identityExtension },
  options(definitions: Readonly<Record<string, { description: string; slots: number }>>) {
    return new Map(Object.entries(parseDefinitions(definitions)));
  },
  activate(lake) {
    const declared = lake.options;
    const definitionFor = (name: string) => {
      const definition = declared.get(name);
      if (definition === undefined)
        throw new Fault(
          "unknown-lease",
          `Unknown lease '${name}'. Declared: ${[...declared.keys()].join(", ")}`,
          { declared: [...declared.keys()] },
        );
      return definition;
    };
    const describe = (tx: ReadTx, name: string) => {
      const { description, slots } = definitionFor(name);
      const holders = store.claims(tx, name);
      return { name, description, slots, free: Math.max(0, slots - holders.length), holders };
    };

    lake.onEmit(identitySessionEnded, ({ holder }, tx) => {
      store.endSession(tx, holder);
    });
    lake.onStart(
      lake.write((tx) => {
        store.initialize(tx);
        // Reconcile sessions that closed while lease cleanup was inactive.
        for (const holder of store.holders(tx)) {
          tx.emit(identityRetentionRequested, { holder });
          const closed = tx.graph.all({
            where: q.and(
              q.eq("state", "closed"),
              q.eq(q.attr(identityAttributes.session), true),
              q.eq(q.attr(identityAttributes.id), holder),
            ),
            includeArchived: true,
          });
          if (closed.length > 0) store.endSession(tx, holder);
        }
      }),
    );

    lake.commands({
      name: "lease",
      description: "Claim, release and inspect exclusive machine resources such as the simulator",
      about: [
        "Leases are owned, visible claims on machine resources that only a few sessions can use at once, such as the iOS simulator.",
        "The lake declares each lease and its slot count.",
        "A claim records the holder identity, reason, working directory and time, and returns a fencing token.",
        "Claims never wait or expire on inactivity: the holder releases, a coordinator terminates, or Botlake releases when the holder's native session reports its end.",
      ].join(" "),
      primer: [
        'Claim before a multi-step session on a leased resource and release as soon as you finish: bl lease claim simulator "verify recipe edit form, task 123-task-id", then bl lease release simulator "verified".',
        "The reason must say what you are doing and name your Botlake task ID.",
        "If the claim fails, the error names each holder: mail them or pick other work; do not wait in a loop.",
        "Claiming a lease you already hold returns your existing claim (existing: true).",
        "Scripts pass --token to release and run bl lease check NAME --token TOKEN before each step; held: false means stop.",
        "bl lease terminate is for coordinators, with a reason saying why the holder could not be reached.",
      ].join(" "),
      examples: [
        "bl lease list",
        'bl lease claim simulator "verify recipe edit form, task 123-task-id"',
        'bl lease release simulator "verified"',
        "bl lease check simulator --token TOKEN",
      ],
      commands: {
        list: {
          description: "List declared leases, their descriptions, free slots and current holders",
          examples: ["bl lease list"],
          input: Schema.Struct({}),
          output: Schema.Struct({ leases: Schema.Array(leaseOutput), usage: Schema.String }),
          handler: () =>
            lake.read((tx) => ({
              leases: [...declared.keys()].map((name) => describe(tx, name)),
              usage,
            })),
        },
        show: {
          description:
            "Show one lease, its holders and recent claim, release and termination history",
          examples: ["bl lease show simulator"],
          input: nameInput,
          args: ["name"],
          output: Schema.Struct({
            ...leaseOutput.fields,
            history: Schema.Array(store.eventOutput),
          }),
          handler: ({ name }) =>
            lake.read((tx) => ({ ...describe(tx, name), history: store.history(tx, name) })),
        },
        claim: {
          description:
            "Take the first free slot as the caller; returns slot, token, holder, reason, cwd, claimedAt and existing. Fails with lease-held naming every holder when full",
          examples: ['bl lease claim simulator "verify recipe edit form, task 123-task-id"'],
          input: Schema.Struct({
            name: text,
            reason: text.annotate({ description: "Purpose and Botlake task ID" }),
          }),
          args: ["name", "reason"],
          output: Schema.Struct({ ...store.claimOutput.fields, existing: Schema.Boolean }),
          handler: ({ name, reason }, call) =>
            lake.write((tx) => {
              const { slots } = definitionFor(name);
              const holder = callerIdentity(call.identity);
              tx.emit(identityRetentionRequested, { holder });
              const held = store.claims(tx, name);
              const mine = held.find((claim) => claim.holder === holder);
              if (mine !== undefined) return { ...mine, existing: true };
              let slot = 0;
              for (const claim of held) {
                if (claim.slot > slot) break;
                if (claim.slot === slot) slot++;
              }
              if (slot >= slots)
                throw new Fault(
                  "lease-held",
                  `Lease '${name}' is fully held: ${held
                    .map(
                      (claim) =>
                        `slot ${claim.slot} by '${claim.holder}' for "${claim.reason}" since ${claim.claimedAt} in ${claim.cwd}`,
                    )
                    .join("; ")}`,
                  { lease: name, holders: held },
                );
              const claim = store.insert(tx, {
                lease: name,
                slot,
                token: crypto.randomUUID(),
                holder,
                reason,
                cwd: call.cwd,
              });
              return { ...claim, existing: false };
            }),
        },
        release: {
          description:
            "Free the caller's slot; returns released false when the caller holds none or the token is stale",
          examples: [
            'bl lease release simulator "verified"',
            'bl lease release simulator "done" --token TOKEN',
          ],
          input: Schema.Struct({
            name: text,
            reason: text.annotate({ description: "Outcome" }),
            token: Schema.optionalKey(
              text.annotate({ description: "Release only if this token still holds the slot" }),
            ),
          }),
          args: ["name", "reason"],
          output: Schema.Struct({
            lease: Schema.String,
            released: Schema.Boolean,
            slot: Schema.NullOr(Schema.Int),
            note: Schema.NullOr(Schema.String),
          }),
          handler: ({ name, reason, token }, call) =>
            lake.write((tx) => {
              definitionFor(name);
              const holder = callerIdentity(call.identity);
              const mine = store.claims(tx, name).find((claim) => claim.holder === holder);
              const note =
                mine === undefined
                  ? `'${holder}' holds no claim on '${name}'`
                  : token !== undefined && token !== mine.token
                    ? `Token is stale; '${holder}' holds slot ${mine.slot} with a newer claim`
                    : null;
              if (mine === undefined || note !== null)
                return { lease: name, released: false, slot: null, note };
              store.end(tx, mine, "release", holder, reason);
              return { lease: name, released: true, slot: mine.slot, note: null };
            }),
        },
        terminate: {
          description:
            "End another holder's claim: NAME with --slot (optional for one-slot leases), or --agent for all of an identity's claims",
          examples: [
            'bl lease terminate simulator --slot 0 --reason "idle 20 min, no mail response"',
            'bl lease terminate --agent IDENTITY --reason "session crashed"',
          ],
          input: Schema.Struct({
            name: Schema.optionalKey(
              text.annotate({ description: "Lease name; omit with --agent" }),
            ),
            slot: Schema.optionalKey(
              Schema.Natural.annotate({ description: "Slot index, with NAME" }),
            ),
            agent: Schema.optionalKey(
              text.annotate({ description: "Terminate every claim held by this identity" }),
            ),
            reason: text.annotate({ description: "Why the holder is being cut off" }),
            token: Schema.optionalKey(
              text.annotate({ description: "Terminate only the claim holding this token" }),
            ),
          }),
          args: ["name"],
          output: Schema.Struct({
            terminated: Schema.Array(store.claimOutput),
            by: Schema.String,
            reason: Schema.String,
          }),
          handler: ({ name, agent, slot, reason, token }, call) =>
            lake.write((tx) => {
              const actor = callerIdentity(call.identity);
              let targets;
              if (agent !== undefined) {
                if (name !== undefined)
                  throw new Fault("lease-target", "Supply exactly one of NAME or --agent");
                if (slot !== undefined)
                  throw new Fault("lease-target", "--slot applies only with NAME");
                targets = store.claimsBy(tx, agent);
              } else {
                if (name === undefined)
                  throw new Fault("lease-target", "Supply exactly one of NAME or --agent");
                const { slots } = definitionFor(name);
                if (slot === undefined && slots > 1)
                  throw new Fault(
                    "lease-target",
                    `Lease '${name}' has ${slots} slots; supply --slot`,
                  );
                targets = store.claims(tx, name).filter((claim) => claim.slot === (slot ?? 0));
              }
              if (token !== undefined) targets = targets.filter((claim) => claim.token === token);
              for (const claim of targets) store.end(tx, claim, "terminate", actor, reason);
              return { terminated: targets, by: actor, reason };
            }),
        },
        check: {
          description:
            "Report whether a token still holds a slot (held), the current holder, and how the claim ended if it did",
          examples: ["bl lease check simulator --token TOKEN"],
          input: Schema.Struct({
            name: text,
            token: text.annotate({ description: "Token returned by claim" }),
          }),
          args: ["name"],
          output: Schema.Struct({
            lease: Schema.String,
            held: Schema.Boolean,
            slot: Schema.NullOr(Schema.Int),
            holder: Schema.NullOr(Schema.String),
            ended: Schema.NullOr(store.eventOutput),
          }),
          handler: ({ name, token }) =>
            lake.read((tx) => {
              definitionFor(name);
              const current = store.byToken(tx, token);
              if (current?.lease === name)
                return {
                  lease: name,
                  held: true,
                  slot: current.slot,
                  holder: current.holder,
                  ended: null,
                };
              return {
                lease: name,
                held: false,
                slot: null,
                holder: null,
                ended: store.ending(tx, token),
              };
            }),
        },
      },
    });
  },
});

function callerIdentity(identity: string | null): string {
  if (identity === null)
    throw new Fault(
      "identity-required",
      "Leases need a caller identity: pass --identity or set BL_ACTOR",
    );
  return identity;
}
