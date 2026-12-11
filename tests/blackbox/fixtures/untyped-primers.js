// Written as an outside author would write it, without Botlake's types: each breaks the contract.
export const undefinedResult = () => {};
export const nullResult = () => null;
export const invalid = () => 42;
export const asynchronous = () => Promise.resolve("not synchronous");
