#!/bin/sh
# A successful worker that omits its output must also block publication.
if [ "$MOCK_EMPTY_OUTPUT" = 1 ]; then
  exit 0
fi
echo 'secret-from-stderr (ERR_WORKER)' >&2
exit 2
