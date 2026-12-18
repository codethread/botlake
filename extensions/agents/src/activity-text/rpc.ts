import * as Data from "effect/Data";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import type * as Scope from "effect/Scope";

import type { ActivityTextStore, TextOperations } from "./index.ts";

type Operation = keyof TextOperations;
type CallPayload = {
  [K in Operation]: { operation: K; args: TextOperations[K]["args"] };
}[Operation];
type TextCall = { kind: "call"; id: number } & CallPayload;
export type TextRequest = TextCall | { kind: "cancel"; id: number };
export type TextReply = {
  [K in Operation]: { id: number; operation: K; result: TextOperations[K]["result"] };
}[Operation];

interface ActivityTextWorker {
  postMessage(request: TextRequest): void;
  on(event: "message", listener: (reply: TextReply) => void): void;
  on(event: "error" | "exit", listener: () => void): void;
  terminate(): Promise<number>;
}

export type LaunchTextWorker = () => ActivityTextWorker;

interface Member {
  worker: ActivityTextWorker;
  pending: Map<number, Deferred.Deferred<TextReply | null>>;
  exited: Deferred.Deferred<void>;
  failed: boolean;
}

class TerminationFailed extends Data.TaggedError("ActivityTextWorkerTerminationFailed") {}

export function openTextWorker(
  launch: LaunchTextWorker,
): Effect.Effect<ActivityTextStore, never, Scope.Scope> {
  return Effect.map(
    Effect.acquireRelease(
      Effect.sync(() => makeHost(launch)),
      (host) => host.close,
    ),
    (host) => host.store,
  );
}

function makeHost(launch: LaunchTextWorker) {
  let member: Member | undefined;
  let closed = false;
  let nextId = 0;

  function start(): Member {
    const worker = launch();
    const next: Member = {
      worker,
      pending: new Map(),
      exited: Deferred.makeUnsafe(),
      failed: false,
    };
    worker.on("error", () => {
      revoke(next);
    });
    worker.on("exit", () => {
      if (member === next) member = undefined;
      revoke(next);
      Deferred.doneUnsafe(next.exited, Effect.void);
    });
    worker.on("message", (reply) => {
      const waiting = next.pending.get(reply.id);
      if (waiting === undefined) return;
      next.pending.delete(reply.id);
      Deferred.doneUnsafe(waiting, Effect.succeed(reply));
    });
    return next;
  }

  const invoke = Effect.fnUntraced(function* <K extends Operation>(
    payload: CallPayload & { operation: K },
    unavailable: () => TextOperations[K]["result"],
  ) {
    // A worker error precedes its exit. Wait interruptibly for ownership to end,
    // so the replacement never opens a day concurrently with the old worker.
    if (member?.failed === true) yield* Deferred.await(member.exited);
    const request: TextCall = { kind: "call", id: ++nextId, ...payload };
    const result = yield* Effect.acquireUseRelease(
      Effect.sync(() => admit(request)),
      (call) => (call === null ? Effect.succeed(null) : Deferred.await(call.reply)),
      (call) =>
        Effect.sync(() => {
          if (call?.owner.pending.delete(request.id) === true)
            post(call.owner, { kind: "cancel", id: request.id });
        }),
    );
    return result !== null && replyTo(result, payload.operation) ? result.result : unavailable();
  });

  function admit(request: TextCall) {
    if (closed || member?.failed === true) return null;
    try {
      member ??= start();
    } catch {
      return null;
    }
    const owner = member;
    const reply = Deferred.makeUnsafe<TextReply | null>();
    owner.pending.set(request.id, reply);
    if (post(owner, request)) return { owner, reply };
    owner.pending.delete(request.id);
    return null;
  }

  const store: ActivityTextStore = {
    write: (...args) => invoke({ operation: "write", args }, unavailableText),
    read: (...args) => invoke({ operation: "read", args }, unavailableText),
    preview: (...args) => invoke({ operation: "preview", args }, unavailableText),
    chunk: (...args) => invoke({ operation: "chunk", args }, unavailableText),
    erase: (...args) => invoke({ operation: "erase", args }, () => ({ erased: false })),
    search: (refs, phrase, maxBytes) =>
      invoke({ operation: "search", args: [refs, phrase, maxBytes] }, () => ({
        scanned: refs.length,
        matches: [],
        missing: [],
        unavailable: refs.map((ref) => ref.sequence),
      })),
    removeDay: (...args) => invoke({ operation: "removeDay", args }, () => ({ removed: false })),
    status: () => invoke({ operation: "status", args: [] }, () => ({ available: false, days: [] })),
  };

  const close = Effect.suspend(() => {
    closed = true;
    const owner = member;
    member = undefined;
    if (owner === undefined) return Effect.void;
    revoke(owner);
    Deferred.doneUnsafe(owner.exited, Effect.void);
    return Effect.tryPromise({
      // Scope shutdown owns termination, which has no abortable Worker API.
      try: (_signal) => owner.worker.terminate(),
      catch: () => new TerminationFailed(),
    }).pipe(Effect.asVoid, Effect.orDie);
  });

  return { store, close };
}

function replyTo<K extends Operation>(
  reply: TextReply,
  operation: K,
): reply is TextReply & { operation: K; result: TextOperations[K]["result"] } {
  return reply.operation === operation;
}

function unavailableText(): { state: "unavailable" } {
  return { state: "unavailable" };
}

function revoke(member: Member): void {
  member.failed = true;
  for (const [id, waiting] of member.pending) {
    member.pending.delete(id);
    Deferred.doneUnsafe(waiting, Effect.succeed(null));
  }
}

function post(member: Member, request: TextRequest): boolean {
  try {
    member.worker.postMessage(request);
    return true;
  } catch {
    // A disappearing transport must not strand this request (or its cancellation).
    return false;
  }
}
