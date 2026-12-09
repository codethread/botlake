export interface ProbeExit {
  readonly code: number;
  /** napi-rs maps Option::None to undefined. */
  readonly signal?: string | null;
}

/** The `custody-probe` surface of botlake-node; only the main thread loads it. */
export interface CustodyProbe {
  /** Spawns through the real native platform; stdout and stderr go to /dev/null. Returns the pid. */
  custodySpawn(argv: string[], cwd: string): number;
  /** Exited and still waitable, without consuming the status. Throws on ECHILD. */
  custodyExited(pid: number): boolean;
  /** True once the exit notice was delivered Ok (consumed); throws with the observer's error. */
  custodyNotice(pid: number): boolean;
  custodyReap(pid: number): ProbeExit;
}

declare function require(name: "botlake-native.node"): CustodyProbe;

export function loadProbe(): CustodyProbe {
  // Keep this literal: bun build --compile resolves and embeds the staged cdylib.
  return require("botlake-native.node");
}
