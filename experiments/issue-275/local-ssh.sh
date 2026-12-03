#!/bin/sh
# Execute the client's remote shell locally so deadline tests can exercise
# the whole protocol without credentials or a listening SSH server.
if [ "$1" = -- ]; then shift; fi
shift
exec sh -c "$*"
