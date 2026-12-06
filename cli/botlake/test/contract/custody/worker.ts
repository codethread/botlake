import assert from "node:assert/strict";

import { loadNative } from "../../../src/adapters/native.ts";
import {
  gatePath,
  isObject,
  launchPayload,
  outputRoot,
  owner,
  ready,
  record,
  request,
} from "./support.ts";

self.onmessage = (event: MessageEvent<unknown>) => {
  void run(event.data).catch((error: unknown) => {
    postMessage({ error: String(error) });
  });
};

async function run(data: unknown) {
  assert.ok(isObject(data));
  const { scratch, fixture } = data;
  assert.ok(typeof scratch === "string" && typeof fixture === "string");
  const custody = await loadNative().openCustody(outputRoot(scratch));
  const child = record(
    await request(
      custody,
      "launch",
      launchPayload("worker", [fixture, "resist", gatePath(scratch)], scratch),
    ),
  );
  const pid = await ready(child.stdout);
  postMessage({ pid, stdout: child.stdout });
  const result = await request(custody, "cancel", { owner, handle: child.handle });
  postMessage({ error: `cancel replied before Worker termination: ${JSON.stringify(result)}` });
}
