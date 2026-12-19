import { expect, test } from "bun:test";

import { bracket } from "../src/sleep/evidence.ts";

const ticks = (value: bigint) => value;

test("a host that has never slept reads zero, and its first sleep is still proven", () => {
  // No sleep: continuous equals uptime at the middle read, so the last uptime read passes it.
  const before = bracket(100n, 101n, 102n, ticks);
  expect(before).toEqual({ kind: "reading", low: 0n, high: 1n });

  // Fifty ticks asleep.
  const after = bracket(150n, 201n, 152n, ticks);
  expect(after).toEqual({ kind: "reading", low: 49n, high: 51n });
  expect(after.kind === "reading" && before.kind === "reading" && after.low > before.high).toBe(
    true,
  );
});

test("impossible tick readings are unsupported, never evidence", () => {
  for (const [first, continuous, last] of [
    [0n, 10n, 10n],
    [100n, 120n, 99n],
    [100n, 99n, 101n],
  ] as const)
    expect(bracket(first, continuous, last, ticks).kind).toBe("unsupported");
});
