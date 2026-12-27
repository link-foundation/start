import { it } from 'bun:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, rmSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { gunzipSync } from 'node:zlib';
import { checkCodeqlResults } from '../../scripts/check-codeql-results.mjs';

function check(run, logs = '[INFO] Done') {
  const dir = mkdtempSync(join(tmpdir(), 'start-codeql-'));
  try {
    writeFileSync(
      join(dir, 'report.sarif'),
      JSON.stringify({
        version: '2.1.0',
        runs: [
          {
            tool: { driver: { name: 'CodeQL' } },
            invocations: [{ executionSuccessful: true }],
            results: [],
            ...run,
          },
        ],
      })
    );
    if (logs) {
      writeFileSync(join(dir, 'interpreter.log'), logs);
    }
    return checkCodeqlResults(dir, dir);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

it('rejects the findings behind successful main uploads', () => {
  for (const [id, count] of [
    [2492146292, 5],
    [2492160118, 10],
    [2492146612, 0],
  ]) {
    // The API strips invocation metadata. Replay results in a local invocation.
    const { results } = JSON.parse(
      gunzipSync(
        readFileSync(
          join(
            import.meta.dirname,
            '../../dev/log/issues/303/pulls/304/logs',
            `${String(id)}.sarif.gz`
          )
        )
      )
    ).runs[0];
    assert.equal(results.length, count);
    if (count) {
      assert.throws(
        () => check({ results }),
        (error) =>
          error.message.includes(results[0].ruleId) &&
          error.message.includes(`${String(count)} CodeQL gate problem`)
      );
    } else {
      assert.equal(check({ results }), 1);
    }
  }
});

it('requires complete analysis even when it reports no findings', () => {
  for (const run of [
    { results: null },
    { tool: null },
    { invocations: [] },
    { invocations: [{ executionSuccessful: false }] },
    { results: [{}] },
    { properties: { metricResults: {} } },
    { properties: { metricResults: [null] } },
  ]) {
    assert.throws(() => check(run));
  }
  for (const key of [
    'toolExecutionNotifications',
    'toolConfigurationNotifications',
  ]) {
    const invoke = (level) =>
      check({
        invocations: [
          {
            executionSuccessful: true,
            [key]: [{ level, message: { text: 'diagnostic' } }],
          },
        ],
      });
    assert.equal(invoke('note'), 1);
    for (const level of [undefined, 'error', 'warning']) {
      assert.throws(() => invoke(level), /Incomplete CodeQL/);
    }
  }
  for (const log of [
    '',
    ' ',
    '[ERROR] export failed',
    'While processing path-problem rule x got a node that does not appear in graph:',
  ]) {
    assert.throws(() => check({}, log));
  }
});

it('distinguishes CodeQL Rust internal count rows from analysis diagnostics', () => {
  const {
    runs: [run],
  } = JSON.parse(
    gunzipSync(
      readFileSync(
        join(
          import.meta.dirname,
          '../../dev/log/issues/303/pulls/304/codeql/rust.sarif.gz'
        )
      )
    )
  );
  const invocation = run.invocations[0];
  const counter = invocation.toolExecutionNotifications.find(
    (row) => row.level === undefined
  );
  assert.equal(
    counter.descriptor.id,
    'rust/diagnostics/type-inference-consistency-counts'
  );
  assert.equal(check(run), 1);

  for (const change of [
    { level: 'warning' },
    { level: 'error' },
    { locations: [{}] },
    {
      descriptor: {
        ...counter.descriptor,
        id: 'rust/diagnostics/extraction-warnings',
      },
    },
    { descriptor: { ...counter.descriptor, index: 0 } },
  ]) {
    invocation.toolExecutionNotifications = [{ ...counter, ...change }];
    assert.throws(() => check(run), /Incomplete CodeQL/);
  }
  invocation.toolExecutionNotifications = [counter];
  assert.throws(() => check({ ...run, properties: {} }), /Incomplete CodeQL/);
  invocation.toolExecutionNotifications = [];
  invocation.toolConfigurationNotifications = [counter];
  assert.throws(() => check(run), /Incomplete CodeQL/);
  invocation.toolConfigurationNotifications = [];
  run.properties.metricResults.find(
    (row) => row.ruleId === 'rust/summary/number-of-files-extracted-with-errors'
  ).value = 1;
  assert.throws(() => check(run), /extraction errors/);
});
