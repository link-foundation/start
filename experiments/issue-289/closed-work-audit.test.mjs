import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'bun:test';

const audit = join(import.meta.dir, 'closed-work-audit.mjs');

function auditRustLog(lines) {
  const directory = mkdtempSync(join(tmpdir(), 'start-audit-'));
  const log = join(directory, 'workflow.log');
  try {
    writeFileSync(
      log,
      lines
        .map((line) => `Rust CI/CD / Test (macos-26)\tTest\t0Z ${line}\n`)
        .join('')
    );
    return Bun.spawnSync([process.execPath, audit, '--log-file', log]);
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
}

test('assigns the tail of a Rust test batch to the correct executable', () => {
  const result = auditRustLog([
    'Running `target/debug/deps/regression_84-0123456789abcdef`',
    'running 2 tests',
    'test first_case ... ok',
    'Running `target/debug/deps/regression_91-0123456789abcdef`',
    'test second_case ... ok',
    'test result: ok. 2 passed; 0 failed',
    'running 1 test',
    'test third_case ... ok',
    'test result: ok. 1 passed; 0 failed',
    'Doc-tests start_command',
    'running 1 test',
    'test src/lib.rs - start_command (line 1) ... ok',
    'test result: ok. 1 passed; 0 failed',
  ]);
  assert.equal(result.exitCode, 0, result.stderr.toString());
  const records = result.stdout.toString().trim().split('\n').map(JSON.parse);
  assert.deepEqual(
    records
      .find(({ number }) => number === 84)
      .namedIssueResults.map(({ name }) => name),
    ['first_case', 'second_case']
  );
  assert.deepEqual(
    records
      .find(({ number }) => number === 91)
      .namedIssueResults.map(({ name }) => name),
    ['third_case']
  );
}, 30000);

test('reports an incomplete Rust batch instead of indexing its results', () => {
  const result = auditRustLog([
    'Running `target/debug/deps/regression_84-0123456789abcdef`',
    'running 2 tests',
    'test first_case ... ok',
  ]);
  assert.notEqual(result.exitCode, 0);
  assert.match(
    result.stderr.toString(),
    /Incomplete Rust test batch for regression_84/
  );
});
