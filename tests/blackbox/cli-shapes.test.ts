import { expect, test } from "bun:test";

import { Runtime } from "@botlake/core";

import { argvShapes } from "../../packages/core/test/cli-shapes.ts";
import { rejected } from "./assert.ts";

test.each(argvShapes)(
  "automatic CLI shape: $name",
  async ({ extensions, calls, refusalDetails }) => {
    const help: unknown[] = [];
    for (const extension of extensions) {
      const runtime = new Runtime({ database: ":memory:" });
      try {
        if (calls === undefined) {
          expect(await rejected(runtime.start([extension]))).toMatchObject({
            code: "cli",
            message:
              "sample: cannot derive CLI from input; provide a CLI Command or use cli: false",
            ...(refusalDetails === undefined ? {} : { details: refusalDetails }),
          });
        } else {
          await runtime.start([extension]);
          for (const { argv, result } of calls)
            expect(await runtime.invoke("sample", [...argv], { argv: true })).toEqual(result);
          help.push(runtime.discovery("sample"));
        }
      } finally {
        await runtime.stop();
      }
    }
    if (calls !== undefined) expect(help[0]).toEqual(help[1]);
  },
);
