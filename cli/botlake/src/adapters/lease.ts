import { closeSync } from "node:fs";

import * as Effect from "effect/Effect";

import type { LeasePort } from "../ports/lease.ts";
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
