/** A child spawned, but the native job did not establish the leader's exit. */
export class UncertainJobExit extends Error {
  constructor(cause: Error) {
    super(cause.message, { cause });
    this.name = "UncertainJobExit";
  }
}
