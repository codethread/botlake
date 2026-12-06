interface Context {
  readonly cwd: string;
  readonly workspace: string;
  readonly worktree: string;
  readonly common: string;
}

interface Native {
  resolveContext(cwd: string, workspace: string, worktree: string, common: string): Context;
  defaultWorkspace(cwd: string, workspaceEnv: string): string;
  timeoutMs(duration: string): number;
  /** null means busy. The caller owns a successful descriptor and releases it with closeSync. */
  tryLock(path: string): number | null;
}

declare function require(name: "botlake-native.node"): Native;

export function loadNative(): Native {
  try {
    // Keep this literal: bun build --compile resolves and embeds the staged cdylib.
    return require("botlake-native.node");
  } catch (cause) {
    throw new Error(
      `cannot load botlake-native.node: ${String(cause)}; check the native architecture and that the temporary directory is writable`,
      { cause },
    );
  }
}
