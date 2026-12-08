import { closeSync } from "node:fs";

import * as Cause from "effect/Cause";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Layer from "effect/Layer";

import type { MemberExit } from "../ports/lake-host.ts";
import { Lease, type LeasePort } from "../ports/lease.ts";
import { io } from "./io.ts";
import { loadNative } from "./native.ts";

export const nativeLease: LeasePort = {
  tryAcquire: (path) =>
    Effect.acquireRelease(
      io(() => loadNative().tryLock(path)),
      (fd) =>
        Effect.sync(() => {
          if (fd !== null) closeSync(fd);
        }),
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
