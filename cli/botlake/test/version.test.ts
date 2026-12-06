import { expect, test } from "bun:test";

import { versionLine } from "../src/entrypoints/version.ts";

test("version matches Go's members, order and fallback build ID from source", async () => {
  const release = (
    await Bun.file(new URL("../../internal/app/VERSION", import.meta.url)).text()
  ).trim();
  expect(versionLine()).toBe(
    `{"cli_build_id":"development","cli_version":"${release}","protocol_version":1}\n`,
  );
});
