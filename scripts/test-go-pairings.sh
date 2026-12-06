#!/bin/sh
# Supervisor and admin select independently. `bun run test` covers the shipping Bun/Bun pair.
set -eu
for BOTLAKE_SUPERVISOR in go bun; do
  for BOTLAKE_ADMIN in go bun; do
    if [ "$BOTLAKE_SUPERVISOR/$BOTLAKE_ADMIN" = bun/bun ]; then continue; fi
    export BOTLAKE_SUPERVISOR BOTLAKE_ADMIN
    echo "Blackbox: supervisor=$BOTLAKE_SUPERVISOR admin=$BOTLAKE_ADMIN"
    bun run test
  done
done
