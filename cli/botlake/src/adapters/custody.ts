import { createHash } from "node:crypto";
import { join } from "node:path";

import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import { Custody, type CustodyHandle, type CustodyPort } from "../ports/custody.ts";
import { IoError } from "./io.ts";
import { type Native, type NativeCustody, loadNative } from "./native.ts";

export function nativeCustodyLayer(home: string) {
  return Layer.succeed(Custody, nativeCustody(home));
}

const call = Effect.fn("custody.call")(<A>(run: () => Promise<A>) =>
  Effect.tryPromise({ try: run, catch: (cause) => new IoError(cause) }),
);

function custody(native: NativeCustody): CustodyHandle {
  return {
    // The addon copies both arguments as it is called and runs the operation to completion on its
    // own threads. Effect's interruption detaches this promise; it has no way to reach the operation.
    request: (op, payload, env) => call(() => native.request(op, payload, env)),
    activeProcesses: call(() => native.activeProcesses()),
    sealAndListLive: call(() => native.sealAndListLive()),
    fault: call(() => native.fault()),
    shutdown: call(() => native.shutdown()),
  };
}

/** Each workspace's custody keeps its ledger under `<home>/processes/<sha256 of its canonical path>`. */
export function nativeCustody(
  home: string,
  load: () => Pick<Native, "openCustody"> = loadNative,
): CustodyPort {
  return {
    open: (workspace) =>
      call(async () => {
        const root = join(home, "processes", createHash("sha256").update(workspace).digest("hex"));
        return custody(await load().openCustody(root));
      }),
  };
}
