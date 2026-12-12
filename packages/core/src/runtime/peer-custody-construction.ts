import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Stream from "effect/Stream";

import { Fault, isFault } from "../core/json.ts";
import type { Peers as LegacyPeers, Processes as LegacyProcesses } from "./context.ts";
import { runSignalledLakeEffect, streamAsIterable } from "./effect-bridge.ts";
import type { ExtensionStop } from "./extension-stop.ts";
import { makeForeignOwner, startForeignMethod, startForeignStream } from "./foreign.ts";
import { validateWireOutput } from "./operations.ts";
import { createPeerCustody, type Peers, type Processes } from "./peer-custody.ts";
import { PeerFault } from "./peer-fault.ts";

export interface PeerCustody {
  readonly peers: Peers;
  readonly processes: Processes;
}

export interface PromisePeers extends Omit<LegacyPeers, "watch"> {
  watch(
    workspace: string,
    events: string[],
    signal?: AbortSignal,
  ): ReturnType<LegacyPeers["watch"]>;
}

/** One backend per capability serves every face: an injected client wins over the socket. */
export function selectPeerCustody(
  options: {
    readonly botlakeSocket?: string;
    readonly peers?: LegacyPeers;
    readonly processes?: LegacyProcesses;
  },
  workspace: string,
  report: (error: unknown) => void,
) {
  const socket =
    options.botlakeSocket === undefined
      ? undefined
      : createPeerCustody(options.botlakeSocket, workspace);
  const native = {
    peers:
      options.peers === undefined
        ? (socket?.peers ?? unavailablePeers)
        : adaptPeers(options.peers, report),
    processes:
      options.processes === undefined
        ? (socket?.processes ?? unavailableProcesses)
        : adaptProcesses(options.processes, report),
  };
  const projected = projectPeerCustody(native);
  return {
    native,
    legacy: {
      peers: options.peers ?? projected.peers,
      processes: options.processes ?? projected.processes,
    },
  };
}

/** An extension's calls are admitted like its other work and end with its stop. */
export function guardPeerCustody(
  { peers, processes }: PeerCustody,
  stop: ExtensionStop,
): PeerCustody {
  const admit = Effect.mapError(stop.admit, faultAsPeer);
  const stopped = Effect.mapError(stop.stopped, faultAsPeer);
  function owned<A>(work: Effect.Effect<A, PeerFault>) {
    return admit.pipe(Effect.andThen(Effect.raceFirst(work, stopped)));
  }
  return {
    peers: {
      resolve: (target, options) => owned(peers.resolve(target, options)),
      call: (target, op, input, options) => owned(peers.call(target, op, input, options)),
      watch: (target, events) =>
        Stream.unwrap(
          admit.pipe(Effect.as(peers.watch(target, events).pipe(Stream.interruptWhen(stopped)))),
        ),
    },
    processes: {
      launch: (spec) => owned(processes.launch(spec)),
      get: (handle) => owned(processes.get(handle)),
      listOwned: (owner) => owned(processes.listOwned(owner)),
      cancel: (handle, owner, key) => owned(processes.cancel(handle, owner, key)),
      acknowledge: (handle, owner, key) => owned(processes.acknowledge(handle, owner, key)),
    },
  };
}

/** Both Promise faces project the same service methods; only the signal comes from the caller. */
export function projectPeerCustody(
  { peers, processes }: PeerCustody,
  lifetime: (signal?: AbortSignal) => AbortSignal | undefined = (signal) => signal,
): { peers: PromisePeers; processes: LegacyProcesses } {
  return {
    peers: {
      resolve: (target, options) =>
        runPeer(peers.resolve(target, options), lifetime(options?.signal)),
      call: (target, op, input, options) =>
        runPeer(peers.call(target, op, input, options), lifetime(options?.signal)),
      watch: (target, events, signal) =>
        streamAsIterable(
          Stream.mapError(peers.watch(target, events), peerAsFault),
          lifetime(signal),
        ),
    },
    processes: {
      launch: (spec) => runPeer(processes.launch(spec), lifetime()),
      get: (handle) => runPeer(processes.get(handle), lifetime()),
      listOwned: (owner) => runPeer(processes.listOwned(owner), lifetime()),
      cancel: (handle, owner, key) => runPeer(processes.cancel(handle, owner, key), lifetime()),
      acknowledge: (handle, owner, key) =>
        runPeer(processes.acknowledge(handle, owner, key), lifetime()),
    },
  };
}

export function runPeer<A>(work: Effect.Effect<A, PeerFault>, signal?: AbortSignal): Promise<A> {
  return runSignalledLakeEffect(Effect.mapError(work, peerAsFault), signal);
}

// -- Private helpers --

const noPeer = new PeerFault({
  code: "peer",
  message: "Peer routing is unavailable",
  details: null,
});
const noProcess = new PeerFault({
  code: "process",
  message: "Botlake custody is unavailable",
  details: null,
});
const unavailablePeers: Peers = {
  resolve: () => Effect.fail(noPeer),
  call: () => Effect.fail(noPeer),
  watch: () => Stream.fail(noPeer),
};
const unavailableProcesses: Processes = {
  launch: () => Effect.fail(noProcess),
  get: () => Effect.fail(noProcess),
  listOwned: () => Effect.fail(noProcess),
  cancel: () => Effect.fail(noProcess),
  acknowledge: () => Effect.fail(noProcess),
};

function peerAsFault({ code, message, details }: PeerFault): Fault {
  return new Fault(code, message, details);
}

function faultAsPeer({ code, message, details }: Fault): PeerFault {
  return new PeerFault({ code, message, details });
}

function foreignPeerFailure(error: unknown) {
  return isFault(error) ? Effect.fail(faultAsPeer(error)) : Effect.die(error);
}

type Report = (error: unknown) => void;

/** Embedded runtimes can still inject R1 clients instead of supplying a socket. */
function adaptPeers(legacy: LegacyPeers, report: Report): Peers {
  return {
    resolve: (target, options) =>
      foreignPeer(`injected resolve ${target}`, report, (signal) =>
        legacy.resolve(target, { ...options, signal }),
      ),
    call: (target, op, input, options) =>
      foreignPeer(`injected call ${target} ${op}`, report, (signal) =>
        legacy.call(target, op, input, { ...options, signal }),
      ).pipe(Effect.flatMap((value) => Effect.mapError(validateWireOutput(value), faultAsPeer))),
    watch: (target, events) =>
      Stream.scoped(
        Stream.unwrap(
          Effect.gen(function* () {
            const foreign = yield* makeForeignOwner({
              label: `injected watch ${target}`,
              reason: () => new Fault("cancelled", "Peer watch closed"),
              report: ({ owner, kind, cause }) => {
                report(new Error(`${owner}: foreign work ${kind}`, { cause }));
              },
            });
            const { stream } = yield* startForeignStream(
              foreign,
              (signal) => legacy.watch(target, events, signal),
              (error) => error,
            ).pipe(Effect.catch((error) => foreignPeerFailure(error)));
            return stream.pipe(
              Stream.catch((error) => Stream.fromEffect(foreignPeerFailure(error))),
            );
          }),
        ),
      ),
  };
}

function adaptProcesses(legacy: LegacyProcesses, report: Report): Processes {
  const process = <A>(label: string, run: () => Promise<A>) =>
    foreignPeer(`injected process ${label}`, report, run);
  return {
    launch: (spec) => process("launch", () => legacy.launch(spec)),
    get: (handle) => process("get", () => legacy.get(handle)),
    listOwned: (owner) => process("list-owned", () => legacy.listOwned(owner)),
    cancel: (handle, owner, key) => process("cancel", () => legacy.cancel(handle, owner, key)),
    acknowledge: (handle, owner, key) =>
      process("acknowledge", () => legacy.acknowledge(handle, owner, key)),
  };
}

const waiterLeft = new Fault("cancelled", "The caller stopped waiting for an injected request");

/**
 * The waiter leaves at once: leaving aborts the request's signal and reports it abandoned. Core
 * still observes it, and reports a later failure other than that abort.
 */
function foreignPeer<A>(label: string, report: Report, run: (signal: AbortSignal) => Promise<A>) {
  return Effect.scoped(
    Effect.gen(function* () {
      const owner = yield* makeForeignOwner({
        label,
        remainingGrace: Effect.succeed(Duration.zero),
        reason: () => waiterLeft,
        report: ({ owner: work, kind, cause }) => {
          report(new Error(`${work}: foreign work ${kind}`, { cause }));
        },
      });
      const { result } = yield* startForeignMethod(owner, run, (error) => error);
      return yield* result;
    }),
  ).pipe(Effect.catch(foreignPeerFailure));
}
