export function hiddenHook<A extends unknown[]>(
  run: (...args: A) => unknown,
): (...args: A) => undefined;
