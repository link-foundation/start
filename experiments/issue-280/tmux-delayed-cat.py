#!/usr/bin/env python3
"""Delay the final pane-log bytes until after the attached client can exit."""

import os
import sys
import time


if len(sys.argv) > 1:
    os.execv('/bin/cat', sys.argv)

source = sys.stdin.buffer
target = sys.stdout.buffer
limit = 1024**2
initial = source.readline(limit)
target.write(initial)
target.flush()
tail = source.read(limit - len(initial))
time.sleep(0.5)
target.write(tail)
