#!/usr/bin/env bun

import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const cwd = mkdtempSync(join(tmpdir(), 'start-bun-test-exit-'));
const fixture = (name, source) => writeFileSync(join(cwd, name), source);
const run = (label, args, drain = '0') => {
  const result = Bun.spawnSync([process.execPath, ...args], {
    cwd,
    env: {
      ...process.env,
      BUN_OPTIONS: `--preload=${Bun.pathToFileURL(join(cwd, 'preload.mjs')).href}`,
      BUN_TEST_DRAIN_EVENT_LOOP: drain,
    },
  });
  assert.equal(result.exitCode, 0, result.stderr.toString());
  console.log(`${label}:\n${result.stdout.toString().trim()}`);
};

try {
  fixture(
    'preload.mjs',
    [
      'process.once("beforeExit", () => console.log("beforeExit"));',
      'process.once("exit", () => console.log("exit"));',
    ].join('\n')
  );
  fixture(
    'native-a.test.mjs',
    'import { test } from "bun:test"; test("a", () => console.log("a"));\n'
  );
  fixture(
    'native-b.test.mjs',
    'import { test } from "bun:test"; test("b", () => console.log("b"));\n'
  );
  fixture(
    'node-compatible.test.mjs',
    'import { test } from "node:test"; test("compatibility", () => console.log("compatibility"));\n'
  );
  fixture(
    'test-preload.mjs',
    'import { afterAll } from "bun:test"; afterAll(() => console.log("afterAll"));\n'
  );
  fixture('child.mjs', 'console.log("child"); process.exit(0);\n');

  run('native tests', ['test', './native-a.test.mjs', './native-b.test.mjs']);
  run('Node-compatible test on Bun', ['test', './node-compatible.test.mjs']);
  run(
    'native tests with event-loop drain enabled',
    ['test', './native-a.test.mjs', './native-b.test.mjs'],
    '1'
  );
  run('native tests with a global lifecycle hook', [
    'test',
    '--preload',
    './test-preload.mjs',
    './native-a.test.mjs',
    './native-b.test.mjs',
  ]);
  run('standalone subprocess', ['child.mjs']);
} finally {
  rmSync(cwd, { force: true, recursive: true });
}
