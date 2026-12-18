import { expect, test } from "bun:test";

import {
  activityCaptureLimit,
  activityTextSchema,
  captureActivityText,
} from "@botlake/native-session";

test("bounded Activity text counts UTF-8 scalars and never cuts them in half", () => {
  expect(activityCaptureLimit).toBe(1_048_576);
  expect(captureActivityText("")).toEqual({
    kind: "whole",
    value: "",
    offeredBytes: 0,
    capturedBytes: 0,
  });
  expect(captureActivityText("\uFEFFé🦊\uD800")).toEqual({
    kind: "whole",
    value: "\uFEFFé🦊�",
    offeredBytes: 12,
    capturedBytes: 12,
  });

  const half = activityCaptureLimit / 2;
  const head = `\uFEFF🦊${"a".repeat(half - 8)}`;
  const tail = `\uFEFF${"z".repeat(half - 11)}é🦊`;
  const text = captureActivityText(`${head}🦊xyé€${tail}`);
  expect(text).toEqual({
    kind: "split",
    head,
    tail,
    offeredBytes: activityCaptureLimit + 8,
    capturedBytes: activityCaptureLimit - 3,
    omittedBytes: 11,
  });
  expect(activityTextSchema.parse(text)).toEqual(text);
});
