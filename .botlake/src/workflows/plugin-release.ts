import { defineWorkflow } from "@botlake/extension-workflow";
import { assign, setup } from "xstate";
import { z } from "zod";

import {
  failureNote,
  gateMeta,
  gateText,
  type GateEvent,
  lastFailure,
  minute,
  scriptProbe,
  user,
  versionSchema,
} from "./release-gates.ts";

/**
 * Release the harness plugin set from one main commit as a plugins-vVERSION tag on dist-plugins.
 * Probes delegate to scripts/plugin-release.ts in this repository, which owns the release mechanics.
 */
const inputSchema = z.object({
  version: versionSchema,
  // Stated by whoever starts the run: granted pushes a gated commit without a human step.
  approval: z.enum(["granted", "ask"]),
});
const commandSchemas = {
  retry: z.object({}),
  prepared: z.object({}),
  approved: z.object({}),
  "not-approved": z.object({ reason: z.string().min(1) }),
  published: z.object({}),
};

const script = "scripts/plugin-release.ts";
const versionParams = z.strictObject({ version: versionSchema });
const probes = [
  scriptProbe({
    script,
    name: "plugins-unreleased",
    description: "origin has no plugins-vVERSION tag and VERSION is newer than every plugins-v tag",
    policy: { everyMs: 30_000, maxAttempts: 3, timeoutMs: minute },
    params: versionParams,
    argv: ({ version }) => ["unreleased", version],
  }),
  scriptProbe({
    script,
    name: "plugins-main",
    description: "origin/main carries VERSION in every harness plugin manifest",
    policy: { everyMs: 30_000, maxAttempts: 2, timeoutMs: minute },
    params: versionParams,
    argv: ({ version }) => ["main", version],
  }),
  scriptProbe({
    script,
    name: "plugins-mail-minimum",
    description: "npm serves the Mail extension version the mail plugin declares as its minimum",
    policy: { everyMs: minute, maxAttempts: 3, timeoutMs: minute },
    params: versionParams,
    argv: ({ version }) => ["mail", version],
  }),
  scriptProbe({
    script,
    name: "plugins-released",
    description:
      "origin's annotated plugins-vVERSION tag is on dist-plugins with a tree identical to a release build of its source commit",
    policy: { everyMs: minute, maxAttempts: 5, timeoutMs: 10 * minute },
    params: versionParams,
    argv: ({ version }) => ["released", version],
  }),
];

interface Context {
  version: string;
  approval: "granted" | "ask";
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
    | { type: "RETRY" | "PREPARED" | "APPROVED" | "PUBLISHED" }
    | { type: "NOT_APPROVED"; data: { reason: string } };
};

function versionGate(context: Context) {
  return { version: context.version };
}

const machine = setup({
  types,
  actions: { recordFailure: assign({ failure: ({ event }) => lastFailure(event) }) },
  guards: {
    // The cleared gate's evidence names the commit main was gated at.
    gatedCommit: ({ context, event }) => gateText(event, "commit") === context.commit,
    preApproved: ({ context }) => context.approval === "granted",
  },
}).createMachine({
  context: ({ input }) => ({ ...input, commit: null, failure: null }),
  initial: "unreleased",
  states: {
    unreleased: {
      meta: gateMeta("Plugin version is unreleased", "plugins-unreleased", versionGate),
      on: { CLEARED: "prepare", EXHAUSTED: { target: "versionTaken", actions: "recordFailure" } },
    },
    versionTaken: {
      meta: {
        title: "Resolve an unavailable plugin version",
        purpose: "implementation",
        commands: { retry: "RETRY" },
        task: ({ context }: { context: Context }) => ({
          instructions: `The unreleased check for plugins ${context.version} failed: ${context.failure ?? "unknown"}.
If the lookup failed transiently, submit retry.
If origin has this or a newer plugins-v tag, abandon this run with \`bl work abandon\` on this task and start a new run with a newer version.`,
        }),
      },
      on: { RETRY: "unreleased" },
    },
    prepare: {
      meta: {
        title: "Put the plugin version on main",
        purpose: "implementation",
        commands: { prepared: "PREPARED" },
        task: ({ context }: { context: Context }) => ({
          instructions: `Make origin/main carry plugins ${context.version}; submit prepared straight away if it already does.
Otherwise run \`bun scripts/plugin-release.ts bump ${context.version}\` and \`bun install\` in a worktree from origin/main,
check that \`mise run plugins\` builds and test the build in each harness with the plugin-testing skill, commit \`chore(plugins): release plugins ${context.version}\`,
land it on main per repository policy, then submit prepared.${failureNote(context.failure)}`,
        }),
      },
      on: { PREPARED: { target: "main", actions: assign({ failure: null }) } },
    },
    main: {
      meta: gateMeta("Main carries the plugin version", "plugins-main", versionGate),
      on: {
        CLEARED: {
          target: "mailMinimum",
          actions: assign({ commit: ({ event }) => gateText(event, "commit") }),
        },
        EXHAUSTED: { target: "prepare", actions: "recordFailure" },
      },
    },
    mailMinimum: {
      // Re-entered gates keep their params, so this one checks origin/main and reports the commit.
      meta: gateMeta(
        "The plugin's minimum Mail version is on npm",
        "plugins-mail-minimum",
        versionGate,
      ),
      on: {
        CLEARED: [
          { guard: "gatedCommit", target: "routeApproval" },
          // origin/main moved after it was gated: gate it again.
          { target: "main" },
        ],
        EXHAUSTED: { target: "mailUnpublished", actions: "recordFailure" },
      },
    },
    mailUnpublished: {
      meta: {
        title: "Publish the Mail version the plugin needs",
        purpose: "implementation",
        commands: { retry: "RETRY" },
        task: ({ context }: { context: Context }) => ({
          instructions: `Plugins ${context.version} at ${context.commit ?? "?"} cannot ship: ${context.failure ?? "unknown"}.
Released lakes would reject the Mail commands this plugin sends.
Release the runtime first (the runtime-release workflow), or, if the plugin does not need that Mail, lower MIN_MAIL_VERSION in plugins/mail/client.ts on main.
Then submit retry; main is gated again.`,
        }),
      },
      on: { RETRY: "main" },
    },
    routeApproval: {
      always: [{ guard: "preApproved", target: "publish" }, { target: "approve" }],
    },
    approve: {
      meta: {
        title: "Approve releasing the plugins",
        purpose: "implementation",
        commands: { approved: "APPROVED", "not-approved": "NOT_APPROVED" },
        task: ({ context }: { context: Context }) => ({
          instructions: `Approve releasing plugins ${context.version} built from main commit ${context.commit ?? "?"}.
The plugins-v${context.version} tag is permanent. Submit approved, or not-approved with the reason to change main.`,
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
        title: "Push the plugin release",
        purpose: "implementation",
        commands: { published: "PUBLISHED" },
        task: ({ context }: { context: Context }) => ({
          instructions: `Release plugins ${context.version}, ${context.approval === "granted" ? "pre-approved by the run input" : "approved by the user"}.
Run \`bun scripts/plugin-release.ts publish ${context.version} --commit ${context.commit ?? "?"}\` from any checkout of this repository.
It builds that commit onto dist-plugins and pushes the branch and the plugins-v${context.version} tag together, so a failed run leaves nothing behind.
Submit published when it reports ok. Otherwise act on its evidence.failure:
- released: origin already has the tag; submit published and the released gate checks it.
- unconfirmed: the push may have landed; run \`bun scripts/plugin-release.ts released ${context.version}\` and submit published if it passes, otherwise rerun publish.
- superseded: another run released a newer version first; abandon this task and start a run with a newer version.
- none (or a crash without a JSON verdict): rerun after a minute; after three consecutive failures, raise a HITL task for the user with the last message and leave this task open.${failureNote(context.failure)}`,
        }),
      },
      on: { PUBLISHED: { target: "released", actions: assign({ failure: null }) } },
    },
    released: {
      meta: gateMeta("The plugin tag matches a rebuild of main", "plugins-released", versionGate),
      on: {
        CLEARED: [
          { guard: "gatedCommit", target: "done" },
          {
            target: "fixRelease",
            actions: assign({
              failure: ({ context, event }) =>
                `plugins-v${context.version} was built from ${gateText(event, "commit") ?? "another commit"}, not the gated ${context.commit ?? "commit"}`,
            }),
          },
        ],
        EXHAUSTED: { target: "fixRelease", actions: "recordFailure" },
      },
    },
    fixRelease: {
      meta: {
        title: "Investigate the plugin release",
        purpose: "exploration",
        commands: { retry: "RETRY" },
        task: ({ context }: { context: Context }) => ({
          instructions: `The released check for plugins ${context.version} is not passing: ${context.failure ?? "unknown"}.
If origin has no plugins-v${context.version} tag, rerun \`bun scripts/plugin-release.ts publish ${context.version} --commit ${context.commit ?? "?"}\`, then submit retry.
A tag on origin is never moved or deleted by this run: if it exists but is wrong, raise a HITL task for the user.`,
        }),
      },
      on: { RETRY: "released" },
    },
    done: { type: "final" },
  },
});

function runBrief({ version, approval }: z.infer<typeof inputSchema>) {
  return {
    title: `Release plugins ${version}`,
    description: `Release the harness plugin set as plugins-v${version} on dist-plugins (approval ${approval}).`,
  };
}

export const pluginRelease = defineWorkflow({
  name: "plugin-release",
  version: "1.1.0",
  description: "Release the harness plugins from one gated main commit as a plugins-vX.Y.Z tag",
  inputSchema,
  commandSchemas,
  machine,
  runBrief,
  probes,
});
