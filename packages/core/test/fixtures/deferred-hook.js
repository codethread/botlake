// JavaScript cannot enforce the declared synchronous callback return.
/** @param {(...args: never) => unknown} run */
export function hiddenHook(run) {
  return run;
}
