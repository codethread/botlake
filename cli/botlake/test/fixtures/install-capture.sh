#!/bin/sh
set -eu

[ "$#" -eq 2 ] && [ "$1" = install ] && [ "$2" = --no-progress ] || exit 21
[ "$PATH" = /caller-path-only ] || exit 22

case "$CAPTURE_CASE" in
  order)
    printf 'one\n'
    printf 'two\n' >&2
    printf 'three\n'
    exit 17
    ;;
  late)
    ( /bin/sleep 0.15; printf 'late\n' >&2 ) &
    printf 'leader\n'
    ;;
  linger)
    # Hold both inherited writers until the probe releases them, with a short self-expiry.
    (
      i=0
      while [ ! -f "release-$STATUS" ] && [ "$i" -lt 160 ]; do
        /bin/sleep 0.05
        i=$((i + 1))
      done
    ) &
    printf 'partial\n' >&2
    exit "$STATUS"
    ;;
  flood)
    # Enough mixed output that writing to a pipe that isn't drained cannot finish.
    printf 'prefix\n'
    /bin/cat flood.txt >&2
    printf 'last diagnostic\n'
    ;;
  deadline|interrupt)
    printf 'running\n' >&2
    printf '%s\n' "$$" > leader.next
    /bin/mv leader.next leader.pid
    exec /usr/bin/yes noise
    ;;
  *) exit 23 ;;
esac
