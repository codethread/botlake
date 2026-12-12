import { z } from "zod";

const errorSchema = z.compile(z.instanceof(Error));

export async function rejected(promise: Promise<unknown>): Promise<Error> {
  try {
    await promise;
  } catch (error) {
    return errorSchema.parse(error);
  }
  throw new Error("Expected a rejected operation");
}

/**
 * A polling bound, not a performance claim: wait for observable state, and fail naming what never
 * happened. The limit is generous because a passing poll costs only the time the state takes.
 */
export async function eventually(
  what: string,
  reached: () => boolean | Promise<boolean>,
  limitMs = 30_000,
): Promise<void> {
  // The limit also bounds a read that never answers. Keep it below the calling test's own
  // timeout, or the runner's anonymous timeout wins and this message never appears.
  const failure = new Error(`Timed out after ${limitMs} ms waiting for ${what}`);
  let timer: ReturnType<typeof setTimeout> | undefined;
  const deadline = performance.now() + limitMs;
  const expired = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      reject(failure);
    }, limitMs);
  });
  // Handled up front: the expiry may fire while the loop sleeps, between two races.
  expired.catch(() => {});
  try {
    for (;;) {
      // No read starts, and no success counts, once the bound has passed.
      if (performance.now() > deadline) throw failure;
      const done = await Promise.race([reached(), expired]);
      if (performance.now() > deadline) throw failure;
      if (done) return;
      // Never sleep past the bound, so the failure surfaces at it, not a poll later.
      await Bun.sleep(Math.max(0, Math.min(10, deadline - performance.now())));
    }
  } finally {
    clearTimeout(timer);
  }
}
