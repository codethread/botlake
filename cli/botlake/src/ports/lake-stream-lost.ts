import * as Data from "effect/Data";

/** A lake reply ended without its proper end, after the bytes already emitted. */
export class LakeStreamLost extends Data.TaggedError("LakeStreamLost")<{
  readonly cause: unknown;
}> {
  override get message(): string {
    return `lake response ended early: ${String(this.cause)}`;
  }
}
