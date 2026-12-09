import { close } from "node:fs";
import { promisify } from "node:util";

import * as Cause from "effect/Cause";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Layer from "effect/Layer";

import type { MemberExit } from "../ports/lake-host.ts";
import { Lease, type LeasePort } from "../ports/lease.ts";
import { IoError } from "./io.ts";
import { loadNative } from "./native.ts";

const closeFd = promisify(close);

const nativeLease: LeasePort = {
  tryAcquire: (path) =>
    Effect.acquireRelease(
      Effect.tryPromise({
        try: () => loadNative().tryLock(path),
        catch: (cause) => new IoError(cause),
      }),
      (fd) => (fd === null ? Effect.void : Effect.promise(() => closeFd(fd))),
    ),
};

/** Probe on a fresh open after reap. Its close is part of the evidence, not part of
 * member custody: even a finalizer defect here cannot invalidate the wait result. */
export const nativeLeaseLayer = Layer.succeed(Lease, nativeLease);

export const probeLease = Effect.fn("lease.probe")((
  lease: LeasePort,
  path: string,
): Effect.Effect<Pick<MemberExit, "lease" | "leaseError">> => {
  return Effect.map(Effect.exit(Effect.scoped(lease.tryAcquire(path))), (result) =>
    Exit.isFailure(result)
      ? { lease: "unknown", leaseError: Cause.pretty(result.cause) }
      : { lease: result.value === null ? "busy" : "available" },
  );
});
