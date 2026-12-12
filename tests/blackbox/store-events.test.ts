import { test } from "bun:test";

import {
  guardsAndJoin,
  orderedDelivery,
  hiddenResults,
  nonBlockingRead,
  caughtHookRefusal,
  hookAuthority,
  sqlCannotControlTransaction,
  sqlRollbackFencesTheRestOfTheWrite,
  revokeBeforeFinalizers,
  typedEventSnapshots,
} from "../../packages/core/test/fixtures/store-events.ts";

test(
  "guards refuse other writers; join borrows the provider's authority in the same commit",
  guardsAndJoin,
);

test(
  "native and legacy handles share transactions, ordered delivery, reports and release",
  orderedDelivery,
);

test(
  "hidden deferred results roll back SQL and graph changes and cannot write through an escaped view",
  hiddenResults,
);

test(
  "read-only graph and named-query lookups work while another SQLite connection holds a write lock",
  nonBlockingRead,
);

test(
  "catching a deferred hook refusal does not salvage any writes or notifications",
  caughtHookRefusal,
);
test("transactional hooks write as the subscriber, not as the emitter", hookAuthority);
test(
  "callback SQL cannot commit, roll back or create savepoints outside Graph's transaction control",
  sqlCannotControlTransaction,
);
test(
  "an implicit SQLite rollback fences later Graph and SQL writes in the callback",
  sqlRollbackFencesTheRestOfTheWrite,
);
test(
  "native observers and hooks are revoked before legacy revokers and owner finalizers",
  revokeBeforeFinalizers,
);
test(
  "native listeners get decoded schema values while the wire gets encoded JSON",
  typedEventSnapshots,
);
