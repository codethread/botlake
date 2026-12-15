#!/usr/bin/env bash
set -euo pipefail
cd "$(git rev-parse --show-toplevel)"
# A short external path is needed by both the offline CLI and Unix socket contracts.
bin=$(mktemp -d /tmp/bl-test.XXXXXX)
quiet=
cleanup() {
  local status=$?
  trap - EXIT
  if [[ -n $quiet ]]; then
    kill -TERM -- "-$quiet" 2>/dev/null || true
    wait "$quiet" 2>/dev/null || true
  fi
  rm -rf "$bin"
  exit "$status"
}
trap cleanup EXIT
mkdir "$bin/exec" "$bin/quiet"
cp out/test-cli/{botlake,bl} "$bin/exec/"
export BOTLAKE_TEST_BUILD_BIN="$bin/exec"
export BOTLAKE_TEST_DEV_ADDON="$PWD/out/test-addons/dev.node"
export BOTLAKE_TEST_RELEASE_ADDON="$PWD/out/test-addons/release.node"

timed() {
  local name=$1 start=$SECONDS
  shift
  echo "=== $name ==="
  "$@"
  echo "=== $name: $((SECONDS - start))s ==="
}

# Job control gives quiet and its socket server a separate process group to cancel together.
set -m
(
  cd cli/botlake/test/contract
  exec env TMPDIR="$bin/quiet" BOTLAKE_QUIET_CONTRACT=1 bun test transport/quiet.test.ts
) &
quiet=$!

timed blackbox bun run test
timed compat bun run test:compat
timed supervisor-contracts bash -c 'cd cli/botlake/test/contract && bun test --path-ignore-patterns=transport/quiet.test.ts'
timed standalone-host bash cli/botlake/test/standalone-lake-host-contract.sh
timed supervisor-custody bun cli/botlake/test/contract/custody/run.ts
timed native-custody bun cli/crates/custody/proof/run.ts
for smoke in runtime-extension cli work work-topology work-repos work-gates work-agent work-auto-bot workflow workflow-recovery; do
  timed "smoke:$smoke" bun "scripts/$smoke-smoke.ts"
done
timed smoke:mail-graph bun scripts/mail-graph/smoke.ts
timed smoke:mail-lifecycle bun scripts/mail-graph/lifecycle-smoke.ts
wait "$quiet"
quiet=
echo '=== quiet: completed ==='
