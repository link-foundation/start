#!/usr/bin/env bun
/** Smoke-test the native ESM entry of the installed command-stream. */
import assert from 'node:assert/strict';
import { join } from 'node:path';

const { $ } = await import(
  Bun.resolveSync('command-stream', join(import.meta.dir, '../js'))
);
const result = $`echo "Hello from ESM"`.sync();
assert.equal(result.stdout.trim(), 'Hello from ESM');
assert.equal(result.code, 0);
console.log('command-stream ESM import and synchronous execution work');
