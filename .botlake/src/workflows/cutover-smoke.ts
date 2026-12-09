import { defineWorkflow } from "@botlake/extension-workflow";
import { assign, setup } from "xstate";
import { z } from "zod";

/** A tiny authored workflow for live coordination checks; it performs no external effects. */
const inputSchema = z.object({});
const commandSchemas = { next: z.object({}), approved: z.object({}) };

function runBrief() {
  return {
    title: "Cutover workflow smoke",
    description: "Record a dummy result, then exercise an explicit HITL checkpoint.",
  };
}

const machine = setup({
  // XState's setup interface uses this empty-object type witness.
  // oxlint-disable-next-line typescript/no-unnecessary-type-assertion, typescript/no-unsafe-type-assertion
  types: {} as {
    context: { result: string | null };
    events: { type: "NEXT" | "APPROVED"; task: string };
  },
}).createMachine({
  id: "cutover-smoke",
  context: { result: null },
  initial: "produce",
  states: {
    produce: {
      meta: {
        title: "Cutover workflow: record result",
        purpose: "implementation",
        commands: { next: "NEXT" },
        task: () => ({
          instructions:
            "Record cutover-20261031-live/workflow in notes, resolve the criterion and close this Work task. The parent submits the authored outcome separately.",
          acceptanceCriteria: ["Record the dummy workflow result and execution identity."],
        }),
      },
      on: {
        NEXT: { target: "review", actions: assign({ result: ({ event }) => event.task }) },
      },
    },
    review: {
      meta: {
        title: "Cutover workflow: parent checkpoint",
        purpose: "review",
        commands: { approved: "APPROVED" },
        task: ({ context }: { context: { result: string | null } }) => ({
          subject: context.result,
          instructions:
            "Dummy checkpoint: inspect the recorded result, then explicitly submit approved. This is a smoke exercise, not a real human approval.",
          audience: "HITL",
          assignee: "remaining-quixotic-quelea",
        }),
      },
      on: { APPROVED: "done" },
    },
    done: { type: "final" },
  },
});

export const cutoverSmoke = defineWorkflow({
  name: "cutover-smoke",
  version: "1.1.0",
  description: "Dummy result and explicit parent checkpoint for real-lake smoke tests",
  inputSchema,
  commandSchemas,
  machine,
  runBrief,
});
