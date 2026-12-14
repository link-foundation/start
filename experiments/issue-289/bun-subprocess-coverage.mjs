#!/usr/bin/env bun

import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import {
  existsSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const cwd = mkdtempSync(join(tmpdir(), 'start-bun-coverage-'));
const fixture = (name, source) => writeFileSync(join(cwd, name), source);
const coverage = (name, directory) =>
  spawnSync(
    process.execPath,
    [
      'test',
      '--coverage-reporter=text',
      '--coverage-reporter=lcov',
      `--coverage-dir=${directory}`,
      `./${name}`,
    ],
    { cwd, encoding: 'utf8' }
  );

try {
  fixture(
    'many-lines.mjs',
    [
      'export function many() {',
      '  let count = 0;',
      ...Array(25).fill('  count += 1;'),
      '  return count;',
      '}',
    ].join('\n')
  );
  fixture(
    'few-lines.mjs',
    'export function few(value) {\n  if (value) {\n    return 1;\n  }\n  return 0;\n}\n'
  );
  fixture('child.mjs', 'console.log("child ran");\nprocess.exit(0);\n');
  fixture(
    'coverage.test.mjs',
    [
      'import { expect, test } from "bun:test";',
      'import { many } from "./many-lines.mjs";',
      'import { few } from "./few-lines.mjs";',
      'test("parent and child code execute", () => {',
      '  expect(many()).toBe(25);',
      '  expect(few(true)).toBe(1);',
      '  const child = Bun.spawnSync([process.execPath, "child.mjs"]);',
      '  expect(child.exitCode).toBe(0);',
      '  expect(child.stdout.toString().trim()).toBe("child ran");',
      '});',
    ].join('\n')
  );

  const parent = coverage('coverage.test.mjs', 'parent');
  assert.equal(parent.status, 0, parent.stderr);
  const output = parent.stdout + parent.stderr;
  console.log(output.trim());
  const lcov = readFileSync(join(cwd, 'parent', 'lcov.info'), 'utf8');
  const total = (key) =>
    [...lcov.matchAll(new RegExp(`^${key}:(\\d+)$`, 'gm'))].reduce(
      (sum, [, count]) => sum + Number(count),
      0
    );
  const found = total('LF');
  const hit = total('LH');
  assert.ok(found > 0, lcov);
  console.log(
    `LCOV line coverage: ${hit}/${found} = ${((hit / found) * 100).toFixed(2)}%`
  );
  console.log(
    `Parent LCOV includes child.mjs: ${/^SF:.*child\.mjs$/m.test(lcov)}`
  );

  const explicitExit = coverage('child.mjs', 'child');
  assert.equal(explicitExit.status, 0, explicitExit.stderr);
  console.log(
    `Bun test writes LCOV after child explicitly exits: ${existsSync(join(cwd, 'child', 'lcov.info'))}`
  );

  fixture(
    'preload.mjs',
    [
      'import { readFileSync, writeFileSync } from "node:fs";',
      'Bun.plugin({ name: "coverage probe", setup(builder) {',
      '  builder.onLoad({ filter: /child\\.mjs$/ }, ({ path }) => ({',
      '    contents: "globalThis.coverageProbe = true;\\n" + readFileSync(path, "utf8"),',
      '    loader: "js",',
      '  }));',
      '}});',
      'process.once("exit", () => writeFileSync("child-hit.txt", String(globalThis.coverageProbe)));',
    ].join('\n')
  );
  const instrumented = spawnSync(process.execPath, ['child.mjs'], {
    cwd,
    encoding: 'utf8',
    env: { ...process.env, BUN_OPTIONS: '--preload ./preload.mjs' },
  });
  assert.equal(instrumented.status, 0, instrumented.stderr);
  console.log(
    `Bun preload sees the child entry and records the explicit exit: ${readFileSync(join(cwd, 'child-hit.txt'), 'utf8')}`
  );
} finally {
  rmSync(cwd, { force: true, recursive: true });
}
