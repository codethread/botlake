import { userInfo } from "node:os";
import { resolve } from "node:path";

import { defineProbe, type GatePolicy } from "@botlake/extension-work";
import { defineWorkflow, type GateEventData } from "@botlake/extension-workflow";
import { assign, setup } from "xstate";
import { z } from "zod";

/**
 * Publish the public @botlake runtime set from one gated commit, then leave main on an unreleased version.
 * Probes delegate to scripts/release.ts in this repository, which owns the release mechanics.
 */
const repository = resolve(import.meta.dirname, "../../..");
const user = userInfo().username;
const cpuLock = "/tmp/agent-cpu.lock";

const versionSchema = z.string().regex(/^\d+\.\d+\.\d+$/u);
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
  opened: z.object({}),
  landed: z.object({}),
};

const verdictSchema = z.object({
  ok: z.boolean(),
  message: z.string().min(1),
  evidence: z.record(z.string(), z.json()).optional(),
});

function releaseProbe(
  name: string,
  description: string,
  policy: GatePolicy,
  argv: (version: string) => string[],
) {
  return defineProbe({
    name,
    description,
    params: z.strictObject({ version: versionSchema }),
    policy,
    async run({ version }, { signal }) {
      const child = Bun.spawn([process.execPath, "scripts/release.ts", ...argv(version)], {
        cwd: repository,
        stdout: "pipe",
        stderr: "pipe",
      });
      const kill = () => {
        child.kill();
      };
      signal.addEventListener("abort", kill);
      try {
        const [code, stdout, stderr] = await Promise.all([
          child.exited,
          new Response(child.stdout).text(),
          new Response(child.stderr).text(),
        ]);
        if (code !== 0 && code !== 1)
          throw new Error(`release.ts exited ${code}: ${stderr.slice(-2000)}`);
        const verdict = verdictSchema.parse(JSON.parse(stdout));
        return {
          outcome: verdict.ok ? "passed" : "failed",
          message: verdict.message,
          evidence: verdict.evidence,
        };
      } finally {
        signal.removeEventListener("abort", kill);
      }
    },
  });
}

const minute = 60_000;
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
  releaseProbe(
    "candidate",
    "The evidence archives are byte-identical to packing their recorded commit, which carries the version and passes packed verification",
    { everyMs: 30_000, maxAttempts: 2, timeoutMs: 45 * minute },
    (version) => ["candidate", version, "--lock", cpuLock],
  ),
  releaseProbe(
    "published",
    "npm serves the full set with matching integrity and the published verifier passes",
    { everyMs: minute, maxAttempts: 30, timeoutMs: 45 * minute },
    (version) => ["published", version, "--lock", cpuLock],
  ),
  releaseProbe(
    "main-open",
    "origin has an annotated npm-vVERSION tag matching the archives, and origin/main records VERSION on a newer unpublished version",
    { everyMs: minute, maxAttempts: 5, timeoutMs: 2 * minute },
    (version) => ["opened", version],
  ),
];

interface Context {
  version: string;
  approval: "granted" | "ask";
  credential: string | null;
  commit: string | null;
  digest: string | null;
  failure: string | null;
}

type GateEvent<T extends string> = { type: T; data: GateEventData };

// XState's setup interface uses empty runtime values to carry compile-time machine types.
// oxlint-disable-next-line typescript/no-unsafe-type-assertion
const types = {} as {
  input: z.infer<typeof inputSchema>;
  context: Context;
  events:
    | GateEvent<"CLEARED" | "EXHAUSTED">
    | { type: "RETRY" | "APPROVED" | "PUBLISHED" | "REGATE" | "OPENED" | "LANDED" }
    | { type: "PREPARED"; data: { commit: string } }
    | { type: "NOT_APPROVED"; data: { reason: string } };
};

type Event = (typeof types)["events"];

/** A string fact from a cleared gate's probe evidence. */
function gateText(event: Event, key: string): string | null {
  if (event.type !== "CLEARED" || event.data.status.status !== "cleared") return null;
  const value = event.data.status.evidence?.[key];
  return typeof value === "string" ? value : null;
}

function lastFailure(event: Event): string | null {
  if (event.type !== "EXHAUSTED") return null;
  const { status } = event.data;
  return status.status === "exhausted" ? status.last.message : null;
}

function gateMeta(title: string, probe: string) {
  return {
    title,
    gate: ({ context }: { context: Context }) => ({ probe, params: { version: context.version } }),
    on: { cleared: "CLEARED", exhausted: "EXHAUSTED" },
  };
}

function failureNote(context: Context): string {
  return context.failure === null ? "" : `\nThe previous attempt failed: ${context.failure}`;
}

const machine = setup({
  types,
  actions: { recordFailure: assign({ failure: ({ event }) => lastFailure(event) }) },
  guards: {
    gatedCommitMatches: ({ context, event }) => gateText(event, "commit") === context.commit,
    preApproved: ({ context }) => context.approval === "granted",
  },
}).createMachine({
  context: ({ input }) => ({
    ...input,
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
        CLEARED: {
          target: "unpublished",
          actions: assign({ credential: ({ event }) => gateText(event, "credential") }),
        },
        EXHAUSTED: { target: "fixAccess", actions: "recordFailure" },
      },
    },
    fixAccess: {
      meta: {
        title: "Fix npm publish access",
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
        commands: { prepared: "PREPARED" },
        task: ({ context }: { context: Context }) => ({
          instructions: `Prepare runtime ${context.version} in a release/runtime-${context.version} worktree from origin/main.
The previous release is the latest npm-v* tag.
Run \`bun scripts/release.ts bump ${context.version}\` and \`bun install\` if main carries another version.
Replace the changelog's Unreleased heading with \`## ${context.version} — <title>\` and describe the changes since that tag.
Run the repository checks, commit, then run \`bun scripts/release.ts pack ${context.version}\` from that worktree.
Submit prepared with the packed commit.${failureNote(context)}`,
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
    candidate: {
      meta: gateMeta("Candidate is sound for its exact commit", "candidate"),
      on: {
        CLEARED: [
          {
            guard: "gatedCommitMatches",
            target: "routeApproval",
            actions: assign({ digest: ({ event }) => gateText(event, "digest") }),
          },
          {
            target: "prepare",
            actions: assign({
              failure: ({ context, event }) =>
                `The evidence records ${gateText(event, "commit") ?? "no commit"}, not the submitted ${context.commit ?? "commit"}; pack the submitted commit.`,
            }),
          },
        ],
        EXHAUSTED: { target: "prepare", actions: "recordFailure" },
      },
    },
    routeApproval: {
      always: [{ guard: "preApproved", target: "publish" }, { target: "approve" }],
    },
    approve: {
      meta: {
        title: "Approve publishing the candidate",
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
        commands: { published: "PUBLISHED", regate: "REGATE" },
        task: ({ context }: { context: Context }) => ({
          instructions: `Publish runtime ${context.version}, ${context.approval === "granted" ? "pre-approved by the run input" : "approved by the user"}.
Run \`bun scripts/release.ts publish ${context.version} --digest ${context.digest ?? "?"} --credential ${context.credential ?? "?"}\` from the release worktree with NPM_TOKEN set.
It publishes only archives npm lacks and records each acceptance; rerun it after any failure.
Submit published when it reports ok. If it reports that the evidence changed, submit regate.`,
        }),
      },
      on: { PUBLISHED: "published", REGATE: "candidate" },
    },
    published: {
      meta: gateMeta("npm serves the full release", "published"),
      on: {
        CLEARED: "land",
        EXHAUSTED: { target: "distribution", actions: "recordFailure" },
      },
    },
    distribution: {
      meta: {
        title: "Investigate published verification",
        commands: { retry: "RETRY" },
        task: ({ context }: { context: Context }) => ({
          instructions: `Published verification for ${context.version} is not passing: ${context.failure ?? "unknown"}.
Accepted versions can take minutes to appear; never publish an accepted version again.
Fix the cause, or rerun the publish command for versions npm never accepted, then submit retry.
An integrity mismatch cannot be fixed by this run; raise a HITL task for the user.`,
        }),
      },
      on: { RETRY: "published" },
    },
    land: {
      meta: {
        title: "Land the release and tag it",
        commands: { landed: "LANDED" },
        task: ({ context }: { context: Context }) => ({
          instructions: `Land release/runtime-${context.version} on main using the repository's worktree finish policy.
Use the title \`chore(release): release runtime ${context.version}\`.
Create an annotated \`npm-v${context.version}\` tag on the landed main commit and push it; create no GitHub release.
Submit landed once origin has both.`,
        }),
      },
      on: { LANDED: "openNext" },
    },
    openNext: {
      meta: {
        title: "Open the next version on main",
        commands: { opened: "OPENED" },
        task: ({ context }: { context: Context }) => ({
          instructions: `Main now carries published ${context.version}; open the next patch version straight away.
Run \`bun scripts/release.ts bump NEXT\` and \`bun install\`, add \`## NEXT — Unreleased\` above the ${context.version} entry.
Commit and land it on main per repository policy, then submit opened.`,
        }),
      },
      on: { OPENED: "mainOpen" },
    },
    mainOpen: {
      meta: gateMeta("Release is tagged and main is unreleased", "main-open"),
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

function runBrief({ version, approval }: z.infer<typeof inputSchema>) {
  return {
    title: `Release runtime ${version}`,
    description: `Publish the public @botlake runtime set at ${version} (approval ${approval}) and leave main unreleased.`,
  };
}

export const runtimeRelease = defineWorkflow({
  name: "runtime-release",
  version: "1.0.0",
  description:
    "Publish the npm runtime set from one gated commit and leave main on an unreleased version",
  inputSchema,
  commandSchemas,
  machine,
  runBrief,
  probes,
});
