import { describe, expect, it } from 'bun:test';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import {
  checkCoverage,
  parseLineCoverage,
} from '../../scripts/check-js-coverage.mjs';

// Verbatim Bun 1.3 text reporter output: the totals row carries no `%` suffix,
// which is why the previous CI grep never matched (issue #158).
const BUN_REPORT = `bun test v1.3.14 (0d9b296a)
-----------------|---------|---------|-------------------
File             | % Funcs | % Lines | Uncovered Line #s
-----------------|---------|---------|-------------------
All files        |  100.00 |   83.33 |
 test/version.js |  100.00 |   83.33 | 38-43,103,105-108
-----------------|---------|---------|-------------------

 14 pass
 0 fail
`;

describe('check-js-coverage', () => {
  it('records native Bun tests and their CLI subprocesses', () => {
    const directory = mkdtempSync(join(tmpdir(), 'start-coverage-test-'));
    const reportPath = join(directory, 'coverage.lcov');
    try {
      const measure = Bun.fileURLToPath(
        new URL('../../scripts/measure-js-coverage.mjs', import.meta.url)
      );
      const result = Bun.spawnSync(
        [
          process.execPath,
          measure,
          reportPath,
          '--smoke',
          '--test-name-pattern',
          // Usage exercises the same CLI entry and exit hooks without invoking
          // host-dependent screen, tmux or Docker probes inside instrumentation.
          'forwards cleanup policy flags|should show usage for no args$',
          'test/command-builder-docker-cleanup.js',
          'test/version.js',
        ],
        {
          env: {
            ...process.env,
            BUN_OPTIONS: '',
            BUN_TEST_DRAIN_EVENT_LOOP: '0',
          },
        }
      );
      expect(result.exitCode, result.stderr.toString()).toBe(0);
      const records = readFileSync(reportPath, 'utf8')
        .replaceAll('\\', '/')
        .split('end_of_record');
      expect(records.filter((record) => record.includes('SF:'))).toHaveLength(
        2
      );
      const coveredLines = (file) =>
        Number(
          records
            .find((record) => record.includes(`SF:src/${file}\n`))
            ?.match(/^LH:(\d+)$/m)?.[1]
        );
      // The usage subprocess loads the command builder but never calls it.
      expect(coveredLines('lib/command-builder.js')).toBeGreaterThan(1);
      expect(coveredLines('bin/cli.js')).toBeGreaterThan(0);
    } finally {
      rmSync(directory, { force: true, recursive: true });
    }
  });

  it('parses line coverage from a real Bun text report', () => {
    expect(parseLineCoverage(BUN_REPORT)).toBe(83.33);
  });

  it('reads the line column, not the function column', () => {
    const report = 'All files | 92.60 | 88.09 |';
    expect(parseLineCoverage(report)).toBe(88.09);
  });

  it('ignores the uncovered-lines column when picking numbers', () => {
    const report = 'All files |  10.00 |  20.00 | 30-40,50';
    expect(parseLineCoverage(report)).toBe(20);
  });

  it('returns null when no totals row is present', () => {
    expect(parseLineCoverage('bun test v1.3.14\n 0 pass\n')).toBeNull();
    expect(parseLineCoverage('')).toBeNull();
    expect(parseLineCoverage(undefined)).toBeNull();
  });

  it('fails instead of skipping when coverage cannot be determined', () => {
    const result = checkCoverage('no table here', 45);
    expect(result.ok).toBe(false);
    expect(result.coverage).toBeNull();
    expect(result.message).toContain('Could not determine coverage');
  });

  it('passes when coverage meets the threshold', () => {
    const result = checkCoverage(BUN_REPORT, 45);
    expect(result.ok).toBe(true);
    expect(result.coverage).toBe(83.33);
  });

  it('fails when coverage is below the threshold', () => {
    const result = checkCoverage(BUN_REPORT, 90);
    expect(result.ok).toBe(false);
    expect(result.message).toContain('below the 90% threshold');
  });

  it('uses the sum of covered and executable lines across files', () => {
    const report = [
      'TN:',
      'SF:src/small.js',
      'LF:2',
      'LH:2',
      'end_of_record',
      'TN:',
      'SF:src/large.js',
      'LF:98',
      'LH:77',
      'end_of_record',
    ].join('\n');
    expect(checkCoverage(report, 80)).toMatchObject({
      ok: false,
      coverage: 79,
    });
    expect(checkCoverage(report.replace('LH:77', 'LH:78'), 80)).toMatchObject({
      ok: true,
      coverage: 80,
    });
  });

  it('rejects missing line counts and partial LCOV records', () => {
    expect(parseLineCoverage('SF:src/a.js\nLF:5\nend_of_record')).toBeNull();
    expect(parseLineCoverage('SF:src/a.js\nLF:5\nLH:5')).toBeNull();
    expect(
      parseLineCoverage('SF:src/a.js\nLF:5\nLH:6\nend_of_record')
    ).toBeNull();
  });
});
