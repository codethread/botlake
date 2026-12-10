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
  versionSchema,
} from "./release-gates.ts";

/**
 * Release the public @botlake runtime set from one gated commit, then leave main on an unreleased version.
 * Pushing the npm-v tag publishes it through GitHub Actions; starting the run is the only approval.
 * Probes delegate to scripts/release.ts in this repository, which owns the release mechanics.
 */
const inputSchema = z.object({ version: versionSchema });
const commandSchemas = {
  retry: z.object({}),
  prepared: z.object({ commit: z.string().regex(/^[0-9a-f]{40}$/u) }),
  regate: z.object({}),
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
    "unpublished",
    "npm has every public package and has never had this version for any of them",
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
  commit: string | null;
  failure: string | null;
}

// XState's setup interface uses empty runtime values to carry compile-time machine types.
// oxlint-disable-next-line typescript/no-unsafe-type-assertion
const types = {} as {
  input: z.infer<typeof inputSchema>;
  context: Context;
  events:
    | GateEvent<"CLEARED" | "EXHAUSTED">
    | { type: "RETRY" | "REGATE" | "OPENED" | "LANDED" }
    | { type: "PREPARED"; data: { commit: string } };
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
  },
}).createMachine({
  context: ({ input }) => ({
    ...input,
    next: nextPatch(input.version),
    commit: null,
    failure: null,
  }),
  initial: "unpublished",
  states: {
    unpublished: {
      meta: gateMeta("Version is unpublished on npm", "unpublished"),
      on: { CLEARED: "prepare", EXHAUSTED: { target: "versionTaken", actions: "recordFailure" } },
    },
    versionTaken: {
      meta: {
        title: "Resolve an unavailable version",
        commands: { retry: "RETRY" },
        task: ({ context }: { context: Context }) => ({
          instructions: `The unpublished check for ${context.version} failed: ${context.failure ?? "unknown"}.
If the registry lookup failed transiently, submit retry.
If npm lacks a package, set it up as docs/engdocs/npm-release.md describes, then submit retry.
If npm has the version, abandon this run with \`bl work abandon\` on this task and start a new run with a free version.`,
        }),
      },
      on: { RETRY: "unpublished" },
    },
    prepare: {
      meta: {
        title: "Prepare the release candidate",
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
            target: "land",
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
    // The tag is the irreversible step: GitHub Actions publishes whatever it names.
    land: {
      meta: {
        title: "Land the release and push its tag",
        commands: { landed: "LANDED", regate: "REGATE" },
        task: ({ context }: { context: Context }) => ({
          instructions: `From the release/runtime-${context.version} worktree, land it on main with \`wktree finish --title "chore(release): release runtime ${context.version}"\`.
The squash policy pushes main, then removes the worktree and its branch; its JSON does not report the landed commit.
Skip this if ${context.commit ?? "the gated commit"} is already on origin/main.
From the canonical root (\`wktree root\`), run \`bun scripts/release.ts tag ${context.version}\`.
It finds the landed commit on origin/main, checks it packs to the gated archives, and pushes an annotated \`npm-v${context.version}\` tag on it; rerunning is safe.
The pushed tag publishes to npm through .github/workflows/publish.yml, with no further approval. Create no GitHub release.
Submit landed once it reports ok. If the landed commit does not match the archives, nothing was tagged: submit regate to prepare the candidate again from main.`,
        }),
      },
      on: { LANDED: "published", REGATE: "candidate" },
    },
    // Workflow, propagation and verifier progress are failed attempts with labelled messages; a verdict clears.
    published: {
      meta: gateMeta("npm serves the full release", "published"),
      on: {
        CLEARED: [
          { guard: "served", target: "openNext" },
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
        commands: { retry: "RETRY" },
        task: ({ context }: { context: Context }) => ({
          instructions: `Published verification for ${context.version} is not passing: ${context.failure ?? "unknown"}.
The gate already waited out npm propagation and reran a failed verifier once, so this is not a routine delay.
If the publish workflow failed, read it with \`gh run view --log-failed\`, fix an external cause and run \`gh run rerun ID --failed\`; it skips versions npm already has. If npm refuses the workflow's identity, raise a HITL task for the user to repair the trust docs/engdocs/npm-release.md describes.
If the tagged code itself is at fault, never move the tag; raise a HITL task for the user to abandon this run and release the next version.
Otherwise fix the cause of the verifier failure, then submit retry; a fresh gate verifies again.
An integrity mismatch cannot be fixed by this run; raise a HITL task for the user.`,
        }),
      },
      on: { RETRY: "published" },
    },
    openNext: {
      meta: {
        title: "Open the next version on main",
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

function runBrief({ version }: z.infer<typeof inputSchema>) {
  return {
    title: `Release runtime ${version}`,
    description: `Publish the public @botlake runtime set at ${version} and leave main unreleased.`,
  };
}

export const runtimeRelease = defineWorkflow({
  name: "runtime-release",
  version: "2.0.0",
  description:
    "Release the npm runtime set from one gated commit by pushing its tag, and leave main on an unreleased version",
  inputSchema,
  commandSchemas,
  machine,
  runBrief,
  probes,
});
