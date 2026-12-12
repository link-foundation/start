#!/bin/sh
# Reproduce a native Screen client leaving the caller's terminal mode changed.
if [ ! -t 0 ]; then
  exec "$START_TEST_SCREEN" "$@"
fi
"$START_TEST_SCREEN" "$@"
status=$?
stty -echo erase '^A' || exit 125
printf 'Screen test client changed terminal mode\n'
exit "$status"
