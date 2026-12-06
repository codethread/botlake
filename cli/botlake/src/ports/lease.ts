import type * as Effect from "effect/Effect";
import type * as Scope from "effect/Scope";

export interface LeasePort {
  /** null means owned elsewhere. The scope closes (never unlocks) its own descriptor. */
  readonly tryAcquire: (path: string) => Effect.Effect<number | null, Error, Scope.Scope>;
}
