#!/usr/bin/env bun
/** Compare Bun.Terminal with a native launch of the same Screen binary. */
import assert from 'node:assert/strict';

const args = process.argv.slice(2);
assert.ok(args.length && process.stdin.isTTY && process.stdout.isTTY);
const { stdin, stdout } = process;
const raw = stdin.isRaw;
let streamClosed;
const stream = new Promise((resolve) => {
  streamClosed = resolve;
});
const child = Bun.spawn(['screen', ...args], {
  terminal: {
    name: process.env.TERM,
    cols: stdout.columns,
    rows: stdout.rows,
    data: (_, bytes) => stdout.write(bytes),
    exit: streamClosed,
  },
});
const resize = () => child.terminal.resize(stdout.columns, stdout.rows);
const input = (data) => child.terminal.write(data);
stdin.setRawMode(true);
stdin.on('data', input);
stdout.on('resize', resize);
try {
  const [code] = await Promise.all([child.exited, stream]);
  process.exitCode = code;
} finally {
  stdout.off('resize', resize);
  stdin.off('data', input);
  stdin.pause();
  stdin.setRawMode(raw);
  child.terminal.close();
}
