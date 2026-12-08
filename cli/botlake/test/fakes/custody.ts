import { createHash } from "node:crypto";
import { join } from "node:path";

import * as Layer from "effect/Layer";

import { nativeCustody } from "../../src/adapters/custody.ts";
import type { NativeCustody } from "../../src/adapters/native.ts";
import { Custody, type ActiveProcess, type LiveHandle } from "../../src/ports/custody.ts";

/** One call the fake received. The test plays custody through it, under its own clock. */
export interface FakeCustodyRequest {
  readonly op: string;
  /** Copied when the call was made, as the addon copies it. */
  readonly payload: Uint8Array;
  readonly env: Readonly<Record<string, string>>;
  /** False until `reply` or `fail`, however the caller fared. */
  readonly settled: boolean;
  reply(bytes: Uint8Array): void;
  fail(message: string): void;
}

export interface FakeCustodyWorkspace {
  readonly requests: readonly FakeCustodyRequest[];
  readonly shutdownCalls: number;
  active: readonly ActiveProcess[];
  live: readonly LiveHandle[];
  fault: string | null;
  /** Shutdown stays pending until `releaseShutdown`. */
  holdShutdown: boolean;
  releaseShutdown(): void;
}

export interface FakeCustody {
  /** One per `open`, in order: like the addon, every open starts a fresh ledger. */
  readonly workspaces: readonly (FakeCustodyWorkspace & { readonly root: string })[];
  /** The most recently opened custody for a canonical workspace path. */
  workspace(path: string): FakeCustodyWorkspace;
  /** Provides this fake as `Custody`. */
  readonly layer: Layer.Layer<Custody>;
}

/**
 * In-memory `CustodyPort`: the real adapter over a scripted addon, so interruption and error
 * behaviour match production. A request waits for the test unless `answer` replies at once.
 */
const home = "/home";

export function fakeCustody(
  answer?: (request: Pick<FakeCustodyRequest, "op" | "payload" | "env">) => Uint8Array,
): FakeCustody {
  const workspaces: (FakeCustodyWorkspace & { readonly root: string })[] = [];

  function create(root: string) {
    const requests: FakeCustodyRequest[] = [];
    let shutdown: Promise<void> | undefined;
    let release = () => {};
    let shutdownCalls = 0;
    let sealed = false;
    const state: FakeCustodyWorkspace & { readonly root: string } = {
      root,
      requests,
      get shutdownCalls() {
        return shutdownCalls;
      },
      active: [],
      live: [],
      fault: null,
      holdShutdown: false,
      releaseShutdown() {
        release();
      },
    };
    const native: NativeCustody = {
      request(op, payload, env) {
        if (sealed && op === "process.launch")
          return Promise.reject(new Error("custody service is closed"));
        // Shutdown refuses launches only; get, list and acknowledge still answer.
        if (shutdown !== undefined && op === "process.launch")
          return Promise.reject(new Error("custody is shut down"));
        const call = Promise.withResolvers<Uint8Array>();
        let settled = false;
        const request: FakeCustodyRequest = {
          op,
          payload: new Uint8Array(payload),
          env: { ...env },
          get settled() {
            return settled;
          },
          reply(bytes) {
            settled = true;
            call.resolve(new Uint8Array(bytes));
          },
          fail(message) {
            settled = true;
            call.reject(new Error(message));
          },
        };
        requests.push(request);
        if (answer !== undefined) request.reply(answer(request));
        return call.promise;
      },
      activeProcesses: async () => state.active.map((process) => ({ ...process })),
      sealAndListLive: async () => {
        sealed = true;
        return state.live
          .map((handle) => ({ ...handle }))
          .toSorted((a, b) => (a.handle < b.handle ? -1 : a.handle > b.handle ? 1 : 0));
      },
      fault: async () => state.fault,
      shutdown() {
        shutdownCalls++;
        shutdown ??= new Promise<void>((resolve) => {
          release = resolve;
          if (!state.holdShutdown) resolve();
        });
        return shutdown;
      },
    };
    return { state, native };
  }

  const port = nativeCustody(home, () => ({
    async openCustody(root) {
      const { state, native } = create(root);
      workspaces.push(state);
      return native;
    },
  }));
  return {
    layer: Layer.succeed(Custody, port),
    workspaces,
    workspace(path) {
      const root = join(home, "processes", createHash("sha256").update(path).digest("hex"));
      const workspace = workspaces.findLast((candidate) => candidate.root === root);
      if (workspace === undefined) throw new Error(`custody not opened for ${path}`);
      return workspace;
    },
  };
}
