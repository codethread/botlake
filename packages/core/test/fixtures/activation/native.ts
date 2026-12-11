import { defineExtension } from "@botlake/core";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";

import provider, { record } from "./legacy.ts";

const registrar = defineExtension({
  name: "native-registrar",
  source: import.meta.url,
  requires: { provider },
  options: (label: string) => ({ label }),
  activate(lake) {
    record(lake.workspace, `native:activate:${lake.options.label}`);
    lake.onStopping(() => {
      record(lake.workspace, "native:revoke");
    });
    lake.onStart(
      Effect.sync(() => {
        record(lake.workspace, "native:start");
      }),
    );
    return Effect.addFinalizer((exit) =>
      Effect.sync(() => {
        record(lake.workspace, Exit.isFailure(exit) ? "native:failed" : "native:stop");
      }),
    );
  },
});

export default registrar("configured");

export const interruptible = defineExtension({
  name: "interruptible",
  options: (options: {
    park: "activation" | "start" | null;
    releaseOnRevoke?: boolean;
    record: (step: string) => void;
  }) => options,
  activate(lake) {
    const { park, releaseOnRevoke, record: note } = lake.options;
    const finalizer = Effect.addFinalizer((exit) =>
      Effect.sync(() => {
        note(Exit.isFailure(exit) ? "failed-exit" : "successful-exit");
      }),
    );
    let release: (() => void) | undefined;
    const wait =
      releaseOnRevoke === true
        ? Effect.callback<void>((resume) => {
            release = () => {
              resume(Effect.void);
            };
            note("parked");
          })
        : Effect.sync(() => {
            note("parked");
          }).pipe(Effect.andThen(Effect.never));
    if (releaseOnRevoke === true) {
      lake.onStopping(() => {
        note("remaining-revoke");
      });
    }
    lake.onStopping(() => {
      note("revoked");
      release?.();
    });
    if (park === "start") lake.onStart(wait);
    lake.onStart(
      Effect.sync(() => {
        note("started");
      }),
    );
    return park === "activation" ? finalizer.pipe(Effect.andThen(wait)) : finalizer;
  },
});
