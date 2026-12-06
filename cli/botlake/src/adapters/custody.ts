import * as Effect from "effect/Effect";

import { CustodyFailed, type CustodyHandle, type CustodyPort } from "../ports/custody.ts";
import { type Native, type NativeCustody, loadNative } from "./native.ts";

function failed(cause: unknown): CustodyFailed {
  return new CustodyFailed({
    message: cause instanceof Error ? cause.message : String(cause),
    cause,
  });
}

const call = <A>(run: () => Promise<A>) => Effect.tryPromise({ try: run, catch: failed });

function handle(native: NativeCustody): CustodyHandle {
  return {
    // The addon copies both arguments as it is called and runs the operation to completion on its
    // own threads. Effect's interruption detaches this promise; it has no way to reach the operation.
    request: (op, payload, env) => call(() => native.request(op, payload, env)),
    activeProcesses: call(() => native.activeProcesses()),
    fault: call(() => native.fault()),
    shutdown: call(() => native.shutdown()),
  };
}

export function nativeCustody(load: () => Pick<Native, "openCustody"> = loadNative): CustodyPort {
  return { open: (root) => call(async () => handle(await load().openCustody(root))) };
}
