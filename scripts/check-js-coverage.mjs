#!/usr/bin/env bun

/**
 * Parse LCOV line counts or a historical Bun text report and enforce a minimum.
 *
 * Bun prints a table whose totals row has no `%` suffix on the numbers:
 *
 *   -------------|---------|---------|-------------------
 *   File         | % Funcs | % Lines | Uncovered Line #s
 *   -------------|---------|---------|-------------------
 *   All files    |   92.60 |   88.09 |
 *
 * The previous inline CI expression (`grep -oP '\d+\.\d+(?=%)'`) therefore
 * never matched, `parseFloat('')` produced NaN and the job printed
 * "Could not determine coverage, skipping check" and passed. That made the
 * coverage gate a permanent false negative (issue #158), so parsing lives here
 * where it is unit tested and a missing/unparsable report is a hard failure.
 *
 * Usage: bun scripts/check-js-coverage.mjs <coverage.lcov> [--threshold 80]
 */

import { readFileSync } from 'fs';
import { pathToFileURL } from 'url';

const TOTALS_LABEL = 'All files';

function parseLcovLineCoverage(report) {
  const records = report.trim().split(/^end_of_record\s*$/m);
  if (records.pop().trim()) {
    return null;
  }
  const files = new Set();
  let total = 0;
  let hit = 0;
  for (const record of records) {
    const file = record.match(/^SF:(.+)$/m)?.[1];
    const found = Number(record.match(/^LF:(\d+)$/m)?.[1]);
    const covered = Number(record.match(/^LH:(\d+)$/m)?.[1]);
    if (
      !file ||
      files.has(file) ||
      !Number.isSafeInteger(found) ||
      !Number.isSafeInteger(covered) ||
      covered > found
    ) {
      return null;
    }
    files.add(file);
    total += found;
    hit += covered;
  }
  return total ? (100 * hit) / total : null;
}

/**
 * Extract line coverage from the report's counts or legacy totals row.
 * @param {string} report Raw coverage report.
 * @returns {number|null} Percentage, or null when the report is incomplete.
 */
export function parseLineCoverage(report) {
  const contents = String(report ?? '');
  if (/^(TN:|SF:)/m.test(contents)) {
    return parseLcovLineCoverage(contents);
  }
  const row = contents
    .split('\n')
    .map((line) => line.trim())
    .filter((line) => line.startsWith(TOTALS_LABEL))
    .pop();
  if (!row) {
    return null;
  }
  const columns = row
    .split('|')
    .map((column) => column.trim())
    .slice(1);
  const numbers = columns
    .map((column) => Number.parseFloat(column))
    .filter((value) => Number.isFinite(value));
  // Columns are `% Funcs`, `% Lines`, `Uncovered Line #s`; line coverage is the
  // second numeric column, and the uncovered-lines column is never a float.
  if (numbers.length < 2) {
    return null;
  }
  return numbers[1];
}

/**
 * Evaluate a coverage report against a threshold.
 * @param {string} report Raw text coverage report.
 * @param {number} threshold Minimum acceptable line coverage.
 * @returns {{ok: boolean, coverage: number|null, message: string}}
 */
export function checkCoverage(report, threshold) {
  const coverage = parseLineCoverage(report);
  if (coverage === null) {
    return {
      ok: false,
      coverage: null,
      message: '❌ Could not determine coverage from the report',
    };
  }
  if (coverage >= threshold) {
    return {
      ok: true,
      coverage,
      message: `✅ Coverage ${coverage.toFixed(2)}% meets the ${threshold}% threshold`,
    };
  }
  return {
    ok: false,
    coverage,
    message: `❌ Coverage ${coverage.toFixed(2)}% is below the ${threshold}% threshold`,
  };
}

function parseArgs(argv) {
  let file = null;
  let threshold = 80;
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === '--threshold' && argv[i + 1]) {
      threshold = Number.parseFloat(argv[i + 1]);
      i++;
    } else if (!file) {
      file = argv[i];
    }
  }
  return { file, threshold };
}

function main() {
  const { file, threshold } = parseArgs(process.argv.slice(2));
  if (!file) {
    console.error(
      'Usage: bun scripts/check-js-coverage.mjs <coverage.lcov> [--threshold 80]'
    );
    process.exit(2);
  }
  if (!Number.isFinite(threshold)) {
    console.error('❌ --threshold must be a number');
    process.exit(2);
  }

  let report;
  try {
    report = readFileSync(file, 'utf8');
  } catch (error) {
    console.error(
      `❌ Could not read coverage report ${file}: ${error.message}`
    );
    process.exit(1);
  }

  const result = checkCoverage(report, threshold);
  console.log(result.message);
  process.exit(result.ok ? 0 : 1);
}

const invokedDirectly =
  process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href;
if (invokedDirectly) {
  main();
}
