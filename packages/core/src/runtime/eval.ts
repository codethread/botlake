import { writeFileSync } from "node:fs";
import { compileFunction } from "node:vm";

import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Predicate from "effect/Predicate";
import * as Schema from "effect/Schema";

import { Fault, jsonSchema, type Json } from "../core/json.ts";
import { q } from "../core/query.ts";
import { failureValue, runLakeEffect, runSignalledLakeEffect } from "./effect-bridge.ts";
import { requestPeer } from "./peer-custody.ts";
import { environmentSchema, failure } from "./protocol.ts";

const readOptions = Schema.decodeUnknownEffect(
  Schema.Struct({
    socket: Schema.NonEmptyString,
    workspace: Schema.NonEmptyString,
    cwd: Schema.NonEmptyString,
    source: Schema.String,
    filename: Schema.String,
    deadline: Schema.Finite,
  }),
  { onExcessProperty: "error" },
);
const readMember = Schema.decodeUnknownEffect(Schema.Struct({ path: Schema.String }));
const readName = Schema.decodeUnknownEffect(Schema.NonEmptyString);
const readJson = Schema.decodeUnknownEffect(jsonSchema);

interface EvalAPI {
  call(name: string, input: Json, options?: { identity?: string }): Promise<Json>;
}

const run = Effect.fnUntraced(function* (data: unknown, environment: unknown) {
  const options = yield* readOptions(data);
  const env = yield* Schema.decodeUnknownEffect(environmentSchema)(environment);
  const deadline = new Fault("deadline", "Eval deadline exceeded");
  const remaining = Clock.currentTimeMillis.pipe(
    Effect.flatMap((now) =>
      options.deadline > now ? Effect.succeed(options.deadline - now) : Effect.fail(deadline),
    ),
  );
  const call = (operation: string, workspace: string, payload: Json) =>
    requestPeer(options.socket, { operation, workspace, cwd: options.cwd, payload }).pipe(
      Effect.mapError(({ code, message, details }) => new Fault(code, message, details)),
    );
  // Trusted caller code, deliberately not a sandbox. The supervisor owns the subprocess
  // deadline, including synchronous JavaScript which cannot be interrupted by Effect.
  const evaluate = compileFunction(
    `"use strict"; return (async () => {\n${options.source}\n})();`,
    ["api", "q"],
    { filename: options.filename },
  );
  const compute = Effect.gen(function* () {
    const member = yield* call("lake-resolve", options.workspace, {}).pipe(
      Effect.flatMap((row) => readMember(row)),
    );
    const result = yield* Effect.tryPromise((signal) => {
      const api: EvalAPI = {
        call(name, input, callOptions) {
          return runSignalledLakeEffect(
            Effect.gen(function* () {
              return yield* call("invoke", member.path, {
                name: yield* readName(name),
                input: yield* readJson(input),
                ...(callOptions?.identity === undefined ? {} : { identity: callOptions.identity }),
                cwd: options.cwd,
                env,
                is_tty: false,
                tty_col: null,
                timeout_ms: yield* remaining,
              });
            }),
            signal,
          );
        },
      };
      const value: unknown = Reflect.apply(evaluate, undefined, [api, q]);
      if (!Predicate.isPromiseLike(value)) throw new Fault("eval", "Expected an async evaluation");
      return value;
    });
    if (result === undefined) throw new Fault("eval", "Eval must return a JSON value; use return");
    return yield* readJson(result);
  });
  return yield* Effect.timeoutOrElse(compute, {
    duration: yield* remaining,
    orElse: () => Effect.fail(deadline),
  });
});

const outcome = await runLakeEffect(
  Effect.exit(
    Effect.tryPromise((_signal) => Bun.stdin.json()).pipe(
      Effect.flatMap((input) => run(input, process.env)),
    ),
  ),
);
writeFileSync(
  3,
  `${JSON.stringify(
    Exit.isSuccess(outcome)
      ? { ok: true, result: outcome.value }
      : { ok: false, error: failure(failureValue(outcome.cause), "eval") },
  )}\n`,
);
process.exit(Exit.isSuccess(outcome) ? 0 : 1);
