import { expect, test } from "bun:test";

import { managedDefaultRefusal, servingHomeRefusal } from "../src/entrypoints/disruption-policy.ts";

test("accept an explicit override only for a missing serving home, never a mismatch", () => {
  const selectedHome = "/account/.botlake";
  const older = { selectedHome, servingHome: undefined, allowDefaultHome: false };
  expect(servingHomeRefusal(older)).toContain("predates the home check");
  expect(servingHomeRefusal(older)).toContain("--allow-default-home");
  expect(servingHomeRefusal({ ...older, allowDefaultHome: true })).toBeUndefined();
  expect(servingHomeRefusal({ ...older, servingHome: "/other", allowDefaultHome: true })).toContain(
    "supervisor reports",
  );
  expect(servingHomeRefusal({ ...older, servingHome: selectedHome })).toBeUndefined();
  expect(managedDefaultRefusal(selectedHome, selectedHome)).toContain("managed agent run");
  expect(managedDefaultRefusal("/fixture", selectedHome)).toBeUndefined();
});
