import { expect, test } from "bun:test";

import { versionLine } from "../src/entrypoints/version.ts";

test("source version reports the shared release and development build ID", async () => {
  const release = (await Bun.file(new URL("../../VERSION", import.meta.url)).text()).trim();
  expect(versionLine()).toBe(
    `{"cli_build_id":"development","cli_version":"${release}","protocol_version":1}\n`,
  );
});
