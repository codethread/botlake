import * as Context from "effect/Context";

/** The transport never interprets the request or frames. EOF policy belongs to the operation. */
export interface Reply {
  /** Peer finished sending; the reply can still be written. */
  readonly readEOF: AbortSignal;
  /** Transport closed, a write failed, or the listener shut down. */
  readonly disconnected: AbortSignal;
  /** One writer: await each write before producing the next frame. Rejects on disconnect.
   * `backpressure` observes when the write starts or stops waiting on the reader. */
  write(bytes: Uint8Array, backpressure?: (blocked: boolean) => void): Promise<void>;
}

/** Owns the reply until it returns. Do not detach writes or abandon custody work on disconnect. */
export type HandleRequest = (line: Uint8Array, reply: Reply) => Promise<void>;

export interface ListenerStats {
  readonly connections: number;
  readonly handlers: number;
  /** Partial request bytes and queued reply bytes; excludes kernel buffers. */
  readonly bufferedBytes: number;
}

/** The caller owns the bound socket. No stale-path removal: that belongs to the lease owner. */
export interface BoundListener {
  inspect(): ListenerStats;
  /** Stop accepting and destroy all sockets. Does not wait for application work to finish. */
  close(): Promise<void>;
}

export type Listen = (
  path: string,
  handle: HandleRequest,
  /** Unexpected server/handler failure, not a peer disconnect. */
  onFailure: (error: unknown) => void,
) => Promise<BoundListener>;

export class ClientDisconnected extends Error {
  constructor(cause?: unknown) {
    super("Client disconnected", { cause });
  }
}

/** Track application work separately: closing its socket need not stop a custody operation. */
export function requestHandlers(handle: HandleRequest, onFailure: (error: unknown) => void) {
  let active = 0;
  return {
    get active() {
      return active;
    },
    async run(this: void, line: Uint8Array, reply: Reply) {
      active++;
      try {
        await handle(line, reply);
      } catch (error) {
        if (!(error instanceof ClientDisconnected)) onFailure(error);
      } finally {
        active--;
      }
    },
  };
}

export const Listener = Context.Service<Listen>("botlake/Listener");

export const ListenerInspection = Context.Service<() => ListenerStats>(
  "botlake/ListenerInspection",
);
