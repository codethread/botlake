#!/usr/bin/env bash
# Run from the root with the repo's pinned toolchain, as part of `mise run test:blackbox`.
set -euo pipefail

cd -- "$(dirname -- "${BASH_SOURCE[0]}")/../../.."
# Short, so the lake sockets under it stay within the Unix socket path limit.
scratch=$(mktemp -d "${TMPDIR:-/tmp}/lh.XXXXXX")
trap 'rm -rf -- "$scratch"' EXIT

mkdir -p "$scratch/addon" "$scratch/probe-bin"
cp "$BOTLAKE_TEST_DEV_ADDON" "$scratch/addon/botlake-native.node"
cc -std=c11 -Wall -Wextra -Werror cli/botlake/test/fixtures/lake-host/exec-probe.c -o "$scratch/probe-bin/bun"

# Pass an unrelated fd through the watchdog, leaving it inheritable in the test supervisor.
exec 9</dev/null
NODE_PATH="$scratch/addon" bun -e '
  import { fixtureEnv } from "./cli/botlake/test/fixtures/home.ts";
  const [probe, entry, scratch] = process.argv.slice(1);
  const suite = Bun.spawn([probe, "--empty-mask", process.execPath, entry, scratch], {
    env: fixtureEnv(`${scratch}/home`, process.env),
    stdio: ["inherit", "inherit", "inherit", "ignore", "ignore", "ignore", "ignore", "ignore", "ignore", 9],
    timeout: 30_000,
    killSignal: "SIGKILL",
  });
  process.exitCode = await suite.exited;
  if (suite.signalCode !== null) console.error(`Lake host contract process terminated: ${suite.signalCode}`);
' "$scratch/probe-bin/bun" cli/botlake/test/standalone-lake-host.contract.ts "$scratch"
