import * as Data from "effect/Data";

import type { Json } from "../core/json.ts";

/** A peer refused, timed out, or went away. A transport failure never retries the request. */
export class PeerFault extends Data.TaggedError("PeerFault")<{
  readonly code: string;
  readonly message: string;
  readonly details: Json;
}> {}
