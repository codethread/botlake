import * as Effect from "effect/Effect";

import type { CustodyHandle, CustodyPort } from "../ports/custody.ts";
import { asError } from "./io.ts";
import { type Native, type NativeCustody, loadNative } from "./native.ts";

const call = <A>(run: () => Promise<A>) => Effect.tryPromise({ try: run, catch: asError });

function handle(native: NativeCustody): CustodyHandle {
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

export function nativeCustody(load: () => Pick<Native, "openCustody"> = loadNative): CustodyPort {
  return { open: (root) => call(async () => handle(await load().openCustody(root))) };
}
