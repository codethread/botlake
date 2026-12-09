import type { GatePolicy } from "@botlake/extension-work";
import { defineWorkflow } from "@botlake/extension-workflow";
import { and, assign, setup } from "xstate";
import { z } from "zod";

import {
  clearedByActor,
  cpuLock,
  failureNote,
  gateFlag,
  gateMeta as releaseGate,
  gateText,
  type GateEvent,
  lastFailure,
  minute,
  scriptProbe,
  user,
  versionSchema,
} from "./release-gates.ts";

/**
 * Publish the public @botlake runtime set from one gated commit, then leave main on an unreleased version.
 * Probes delegate to scripts/release.ts in this repository, which owns the release mechanics.
 */
const inputSchema = z.object({
  version: versionSchema,
  // Stated by whoever starts the run: granted publishes a sound candidate without a human step.
  approval: z.enum(["granted", "ask"]),
});
const commandSchemas = {
  retry: z.object({}),
  prepared: z.object({ commit: z.string().regex(/^[0-9a-f]{40}$/u) }),
  approved: z.object({}),
  "not-approved": z.object({ reason: z.string().min(1) }),
  published: z.object({}),
  regate: z.object({}),
  access: z.object({}),
  opened: z.object({}),
  landed: z.object({}),
};

const versionParams = z.strictObject({ version: versionSchema });

function releaseProbe(
  name: string,
  description: string,
  policy: GatePolicy,
  argv: (version: string, gate: string) => string[],
) {
  return scriptProbe({
    script: "scripts/release.ts",
    name,
    description,
    policy,
    params: versionParams,
    argv: ({ version }, gate) => argv(version, gate),
  });
}

/** The patch after VERSION, fixed when the run starts so the task and the final gate agree. */
function nextPatch(version: string): string {
  const [major, minor, patch] = version.split(".");
  return `${major}.${minor}.${Number(patch) + 1}`;
}

const probes = [
  releaseProbe(
    "npm-access",
    "NPM_TOKEN in the lake environment can publish every public @botlake package without a one-time password",
    { everyMs: minute, maxAttempts: 3, timeoutMs: 2 * minute },
    () => ["access"],
  ),
  releaseProbe(
    "unpublished",
    "npm has never had this version for any public package",
    { everyMs: 30_000, maxAttempts: 3, timeoutMs: minute },
    (version) => ["unpublished", version],
  ),
  // Polled: each attempt reports the detached verifier's phase until a verdict clears the gate.
  // The budget covers a 30-minute lock wait plus packed verification.
  releaseProbe(
    "candidate",
    "A verdict exists on whether the evidence archives are byte-identical to packing their recorded commit, which carries the version and passes packed verification",
    { everyMs: 30_000, maxAttempts: 150, timeoutMs: 5 * minute },
    (version, gate) => ["candidate", version, "--gate", gate, "--lock", cpuLock],
  ),
  releaseProbe(
    "published",
    "A verdict exists on whether npm serves the full set with matching integrity and the published verifier passes",
    { everyMs: minute, maxAttempts: 90, timeoutMs: 5 * minute },
    (version, gate) => ["published", version, "--gate", gate, "--lock", cpuLock],
  ),
  scriptProbe({
    script: "scripts/release.ts",
    name: "main-open",
    description:
      "origin has an annotated npm-vVERSION tag matching the archives, and origin/main records VERSION and carries exactly NEXT unpublished",
    policy: { everyMs: minute, maxAttempts: 5, timeoutMs: 2 * minute },
    params: z.strictObject({ version: versionSchema, next: versionSchema }),
    argv: ({ version, next }) => ["opened", version, "--next", next],
  }),
];

interface Context {
  version: string;
  next: string;
  approval: "granted" | "ask";
  credential: string | null;
  commit: string | null;
  digest: string | null;
  failure: string | null;
}

// XState's setup interface uses empty runtime values to carry compile-time machine types.
// oxlint-disable-next-line typescript/no-unsafe-type-assertion
const types = {} as {
  input: z.infer<typeof inputSchema>;
  context: Context;
  events:
    | GateEvent<"CLEARED" | "EXHAUSTED">
    | { type: "RETRY" | "APPROVED" | "PUBLISHED" | "REGATE" | "ACCESS" | "OPENED" | "LANDED" }
    | { type: "PREPARED"; data: { commit: string } }
    | { type: "NOT_APPROVED"; data: { reason: string } };
};

function gateMeta(title: string, probe: string) {
  return releaseGate(title, probe, (context: Context) => ({ version: context.version }));
}

const machine = setup({
  types,
  actions: { recordFailure: assign({ failure: ({ event }) => lastFailure(event) }) },
  guards: {
    gatedCommitMatches: ({ context, event }) => gateText(event, "commit") === context.commit,
    sound: ({ event }) => gateFlag(event, "sound") === true,
    served: ({ event }) => clearedByActor(event) || gateFlag(event, "served") === true,
    // Only a publish task re-proves access after the candidate is gated.
    publishing: ({ context }) => context.digest !== null,
    preApproved: ({ context }) => context.approval === "granted",
  },
}).createMachine({
  context: ({ input }) => ({
    ...input,
    next: nextPatch(input.version),
    credential: null,
    commit: null,
    digest: null,
    failure: null,
  }),
  initial: "access",
  states: {
    access: {
      meta: gateMeta("npm publish access for @botlake", "npm-access"),
      on: {
        CLEARED: [
          {
            guard: "publishing",
            target: "publish",
            actions: assign({ credential: ({ event }) => gateText(event, "credential") }),
          },
          {
            target: "unpublished",
            actions: assign({ credential: ({ event }) => gateText(event, "credential") }),
          },
        ],
        EXHAUSTED: { target: "fixAccess", actions: "recordFailure" },
      },
    },
    fixAccess: {
      meta: {
        title: "Fix npm publish access",
        purpose: "implementation",
        commands: { retry: "RETRY" },
        task: ({ context }: { context: Context }) => ({
          instructions: `The release cannot start: ${context.failure ?? "npm access failed"}.
The release uses only the NPM_TOKEN environment variable of the Botlake lake and its agents; ~/.npmrc is ignored.
Provide a granular npm token with package write access to @botlake, 2FA bypass and an expiry beyond the release.
Export it as NPM_TOKEN where the lake starts, restart that lake, confirm \`bun scripts/release.ts access\` passes, then submit retry.`,
          audience: "HITL",
          assignee: user,
          priority: "P1",
        }),
      },
      on: { RETRY: "access" },
    },
    unpublished: {
      meta: gateMeta("Version is unpublished on npm", "unpublished"),
      on: { CLEARED: "prepare", EXHAUSTED: { target: "versionTaken", actions: "recordFailure" } },
    },
    versionTaken: {
      meta: {
        title: "Resolve an unavailable version",
        purpose: "implementation",
        commands: { retry: "RETRY" },
        task: ({ context }: { context: Context }) => ({
          instructions: `The unpublished check for ${context.version} failed: ${context.failure ?? "unknown"}.
If the registry lookup failed transiently, submit retry.
If npm has the version, abandon this run with \`bl work abandon\` on this task and start a new run with a free version.`,
        }),
      },
      on: { RETRY: "unpublished" },
    },
    prepare: {
      meta: {
        title: "Prepare the release candidate",
        purpose: "implementation",
        commands: { prepared: "PREPARED" },
        task: ({ context }: { context: Context }) => ({
          instructions: `Prepare runtime ${context.version} in a release/runtime-${context.version} worktree from origin/main.
The previous release is the latest npm-v* tag.
Run \`bun scripts/release.ts bump ${context.version}\` and \`bun install\` if main carries another version.
Replace the changelog's Unreleased heading with \`## ${context.version} — <title>\` and describe the changes since that tag.
Commit, then run the repository checks from that worktree through the shared CPU lock:
\`qlock exec --lock ${cpuLock} -w 1800 -- bun run check\` and \`qlock exec --lock ${cpuLock} -w 1800 -- bun run test\`.
On exit 75 the queue wait timed out: rerun the same command with the \`--ticket\` it reports before \`--\`.
Fix and commit any failure, then run \`bun scripts/release.ts pack ${context.version}\` from that worktree.
Submit prepared with the packed commit.${failureNote(context.failure)}`,
          acceptanceCriteria: ["The packed commit is the release branch head and its checks pass."],
        }),
      },
      on: {
        PREPARED: {
          target: "candidate",
          actions: assign({ commit: ({ event }) => event.data.commit, failure: null }),
        },
      },
    },
    // While pending, the gate's last attempt message shows the verifier's phase and elapsed time.
    candidate: {
      meta: gateMeta("Candidate verdict for its exact commit", "candidate"),
      on: {
        CLEARED: [
          {
            guard: and(["sound", "gatedCommitMatches"]),
            target: "routeApproval",
            actions: assign({ digest: ({ event }) => gateText(event, "digest") }),
          },
          {
            guard: "sound",
            target: "prepare",
            actions: assign({
              failure: ({ context, event }) =>
                `The evidence records ${gateText(event, "commit") ?? "no commit"}, not the submitted ${context.commit ?? "commit"}; pack the submitted commit.`,
            }),
          },
          {
            target: "prepare",
            actions: assign({ failure: ({ event }) => gateText(event, "reason") }),
          },
        ],
        EXHAUSTED: {
          target: "prepare",
          actions: assign({
            failure: ({ event }) =>
              `Candidate verification did not finish within the gate's budget: ${lastFailure(event) ?? "unknown"}`,
          }),
        },
      },
    },
    routeApproval: {
      always: [{ guard: "preApproved", target: "publish" }, { target: "approve" }],
    },
    approve: {
      meta: {
        title: "Approve publishing the candidate",
        purpose: "implementation",
        commands: { approved: "APPROVED", "not-approved": "NOT_APPROVED" },
        task: ({ context }: { context: Context }) => ({
          instructions: `Approve publishing runtime ${context.version} from commit ${context.commit ?? "?"} (evidence digest ${context.digest ?? "?"}).
Publishing to npm is irreversible. Submit approved, or not-approved with the reason to change the candidate.`,
          audience: "HITL",
          assignee: user,
          priority: "P1",
        }),
      },
      on: {
        APPROVED: "publish",
        NOT_APPROVED: {
          target: "prepare",
          actions: assign({ failure: ({ event }) => `Not approved: ${event.data.reason}` }),
        },
      },
    },
    publish: {
      meta: {
        title: "Publish the gated archives",
        purpose: "implementation",
        commands: { published: "PUBLISHED", regate: "REGATE", access: "ACCESS" },
        task: ({ context }: { context: Context }) => ({
          instructions: `Publish runtime ${context.version}, ${context.approval === "granted" ? "pre-approved by the run input" : "approved by the user"}.
Run \`bun scripts/release.ts publish ${context.version} --digest ${context.digest ?? "?"} --credential ${context.credential ?? "?"}\` from the release worktree with NPM_TOKEN set.
It publishes only archives npm lacks and records each acceptance, so reruns never publish twice.
Submit published when it reports ok. Otherwise act on its evidence.failure:
- retryable (or a crash without a JSON verdict): rerun after a minute; after three consecutive failures, raise a HITL task for the user with the last message and leave this task open.
- evidence-changed: the archives differ from the gated candidate; submit regate without rerunning.
- credential: NPM_TOKEN is missing, rejected or not the one the access gate proved; do not rerun. Submit access: the run re-proves NPM_TOKEN and reissues this task with the new credential.
- conflict: npm already serves different bytes for this version, which this run cannot fix; raise a HITL task for the user and leave this task open.`,
        }),
      },
      on: { PUBLISHED: "published", REGATE: "candidate", ACCESS: "access" },
    },
    // Propagation and verifier progress are failed attempts with labelled messages; a verdict clears.
    published: {
      meta: gateMeta("npm serves the full release", "published"),
      on: {
        CLEARED: [
          { guard: "served", target: "land" },
          {
            target: "distribution",
            actions: assign({ failure: ({ event }) => gateText(event, "reason") }),
          },
        ],
        EXHAUSTED: { target: "distribution", actions: "recordFailure" },
      },
    },
    distribution: {
      meta: {
        title: "Investigate published verification",
        purpose: "exploration",
        commands: { retry: "RETRY" },
        task: ({ context }: { context: Context }) => ({
          instructions: `Published verification for ${context.version} is not passing: ${context.failure ?? "unknown"}.
The gate already waited out npm propagation and reran a failed verifier once, so this is not a routine delay.
If npm still lists only part of the set, rerun the publish command for versions npm never accepted; it never republishes an accepted one.
Otherwise fix the cause of the verifier failure, then submit retry; a fresh gate verifies again.
An integrity mismatch cannot be fixed by this run; raise a HITL task for the user.`,
        }),
      },
      on: { RETRY: "published" },
    },
    land: {
      meta: {
        title: "Land the release and tag it",
        purpose: "implementation",
        commands: { landed: "LANDED" },
        task: ({ context }: { context: Context }) => ({
          instructions: `From the release/runtime-${context.version} worktree, land it on main with \`wktree finish --title "chore(release): release runtime ${context.version}"\`.
The squash policy pushes main, then removes the worktree and its branch; its JSON does not report the landed commit.
From the canonical root (\`wktree root\`), run \`bun scripts/release.ts tag ${context.version}\`.
It finds the commit titled above on origin/main, checks it packs to the published archives, and pushes an annotated \`npm-v${context.version}\` tag on it; rerunning is safe.
Create no GitHub release. Submit landed once it reports ok.`,
        }),
      },
      on: { LANDED: "openNext" },
    },
    openNext: {
      meta: {
        title: "Open the next version on main",
        purpose: "implementation",
        commands: { opened: "OPENED" },
        task: ({ context }: { context: Context }) => ({
          instructions: `Main now carries published ${context.version}; open ${context.next} straight away. The final gate requires exactly ${context.next}.
In a worktree from origin/main, run \`bun scripts/release.ts bump ${context.next}\` and \`bun install\`, and add \`## ${context.next} — Unreleased\` above the ${context.version} entry.
Land it with \`wktree finish --title "chore(release): open runtime ${context.next}"\`, then submit opened.`,
        }),
      },
      on: { OPENED: "mainOpen" },
    },
    mainOpen: {
      meta: releaseGate(
        "Release is tagged and main is unreleased",
        "main-open",
        (context: Context) => ({
          version: context.version,
          next: context.next,
        }),
      ),
      on: { CLEARED: "done", EXHAUSTED: { target: "fixMain", actions: "recordFailure" } },
    },
    fixMain: {
      meta: {
        title: "Fix main after the release",
        purpose: "implementation",
        commands: { retry: "RETRY" },
        task: ({ context }: { context: Context }) => ({
          instructions: `origin/main does not yet close release ${context.version}: ${context.failure ?? "unknown"}.
Land a fix on main per repository policy, then submit retry.`,
        }),
      },
      on: { RETRY: "mainOpen" },
    },
    done: { type: "final" },
  },
});

function runBrief({ version, approval }: z.infer<typeof inputSchema>) {
  return {
    title: `Release runtime ${version}`,
    description: `Publish the public @botlake runtime set at ${version} (approval ${approval}) and leave main unreleased.`,
  };
}

export const runtimeRelease = defineWorkflow({
  name: "runtime-release",
  version: "1.1.0",
  description:
    "Publish the npm runtime set from one gated commit and leave main on an unreleased version",
  inputSchema,
  commandSchemas,
  machine,
  runBrief,
  probes,
});
