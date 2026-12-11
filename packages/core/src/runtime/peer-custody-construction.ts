import type { Peers, Processes } from "./context.ts";

export function selectPeerCustody(
  options: { peers?: Peers; processes?: Processes },
  unavailable: { peers: () => Peers; processes: Processes },
): { peers: Peers; processes: Processes } {
  return {
    processes: options.processes ?? unavailable.processes,
    peers: options.peers ?? unavailable.peers(),
  };
}
