import { defineWorkflow } from "@botlake/extension-workflow";
import { setup } from "xstate";
import { z } from "zod";

const inputSchema = z.object({});
const commandSchemas = { approved: z.object({}), next: z.object({}), revise: z.object({}) };
function runBrief() {
  return {
    description: "Prepare, implement and verify documentation and API branches, then hand off.",
    title: "Parallel implementation",
  };
}

// Commands are scoped to a branch: an unqualified NEXT would reach both regions.
const machine = setup({}).createMachine({
  id: "parallel-work",
  initial: "prepare",
  states: {
    done: { type: "final" },
    handoff: {
      meta: {
        title: "Hand off change",
        purpose: "implementation",
        commands: { next: "REPORTED" },
        task: () => ({ instructions: "Summarize both completed branches." }),
      },
      on: { REPORTED: "done" },
    },
    implementation: {
      meta: {
        title: "Implementation",
        task: () => ({ instructions: "Complete both branches." }),
      },
      onDone: "handoff",
      states: {
        api: {
          initial: "implement",
          meta: {
            title: "API",
            task: () => ({ instructions: "Implement and exercise the API." }),
          },
          states: {
            done: { type: "final" },
            implement: {
              meta: {
                title: "Implement API",
                purpose: "implementation",
                commands: { next: "API.IMPLEMENTED" },
                task: () => ({ instructions: "Make the API change." }),
              },
              on: { "API.IMPLEMENTED": "verify" },
            },
            verify: {
              meta: {
                title: "Verify API",
                purpose: "exploration",
                commands: { next: "API.VERIFIED" },
                task: () => ({ instructions: "Exercise the API contract." }),
              },
              on: { "API.VERIFIED": "done" },
            },
          },
        },
        docs: {
          initial: "write",
          meta: {
            title: "Documentation",
            task: () => ({ instructions: "Write and check the documentation." }),
          },
          states: {
            check: {
              meta: {
                title: "Check docs",
                purpose: "exploration",
                commands: { approved: "DOCS.APPROVED", revise: "DOCS.REVISE" },
                task: () => ({
                  instructions: "Try the documented command; choose revise if it fails.",
                }),
              },
              on: { "DOCS.APPROVED": "done", "DOCS.REVISE": "write" },
            },
            done: { type: "final" },
            write: {
              meta: {
                title: "Write docs",
                purpose: "implementation",
                commands: { next: "DOCS.WRITTEN" },
                task: () => ({ instructions: "Update the usage guide." }),
              },
              on: { "DOCS.WRITTEN": "check" },
            },
          },
        },
      },
      type: "parallel",
    },
    prepare: {
      meta: {
        title: "Prepare change",
        purpose: "exploration",
        commands: { next: "PREPARED" },
        task: () => ({ instructions: "Identify the change to implement." }),
      },
      on: { PREPARED: "implementation" },
    },
  },
});

export const workflow = defineWorkflow({
  name: "parallel",
  version: "1.0.0",
  description: "Prepare, implement and verify parallel documentation and API branches.",
  inputSchema,
  commandSchemas,
  machine,
  runBrief,
});
