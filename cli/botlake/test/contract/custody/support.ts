import assert from "node:assert/strict";
import { constants } from "node:os";
import { join } from "node:path";

import type { NativeCustody } from "../../../src/adapters/native.ts";

export const owner = "contract-owner";
const encoder = new TextEncoder();
const decoder = new TextDecoder("utf-8", { fatal: true });

export const outputRoot = (scratch: string) => join(scratch, "custody");
export const gatePath = (scratch: string) => join(scratch, "gate");

export function launchPayload(key: string, argv: string[], cwd: string, stdin?: string) {
  return { owner, key, launch_spec: { argv, cwd, stdin } };
}

export function encode(payload: object): Uint8Array {
  return encoder.encode(JSON.stringify(payload));
}

export function decode(bytes: Uint8Array): unknown {
  assert.ok(bytes instanceof Uint8Array, "custody must return bytes");
  return JSON.parse(decoder.decode(bytes));
}

export async function request(
  custody: NativeCustody,
  op: string,
  payload: object,
): Promise<unknown> {
  return decode(await custody.request(`process.${op}`, encode(payload), {}));
}

export function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}

export function record(value: unknown) {
  assert.ok(isObject(value), "expected a custody record");
  const { handle, phase, output, exit, cancellation, launch_failure: launchFailure } = value;
  assert.equal(typeof handle, "string");
  assert.ok(typeof handle === "string" && handle.length > 0, "missing custody handle");
  assert.ok(isObject(output), "missing custody output references");
  const { stdout_ref: stdout, stderr_ref: stderr } = output;
  assert.ok(typeof stdout === "string" && typeof stderr === "string", "bad output references");
  return { handle, phase, stdout, stderr, exit, cancellation, launchFailure };
}

export async function until<T>(
  description: string,
  check: () => T | undefined | Promise<T | undefined>,
  budgetMs = 4000,
): Promise<T> {
  const deadline = performance.now() + budgetMs;
  do {
    const value = await check();
    if (value !== undefined) return value;
    await Bun.sleep(10);
  } while (performance.now() < deadline);
  throw new Error(`${description}: not observed within ${budgetMs}ms`);
}

export async function ready(stdout: string): Promise<number> {
  return until(`fixture readiness at ${stdout}`, async () => {
    const text = await Bun.file(stdout).text();
    const match = /^ready ([1-9]\d*)\n/u.exec(text);
    if (match?.[1] !== undefined) return Number(match[1]);
  });
}

export async function gone(pid: number): Promise<void> {
  await until(
    `fixture pid ${pid} reaped`,
    () => {
      try {
        // Observation only. Cleanup never signals a numeric PID or process group.
        process.kill(pid, 0);
      } catch (error) {
        if (isObject(error) && error["errno"] === constants.errno.ESRCH) return true;
        if (isObject(error) && error["code"] === "ESRCH") return true;
        throw error;
      }
    },
    7000,
  );
}
