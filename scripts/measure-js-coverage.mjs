#!/usr/bin/env bun

import { spawnSync } from 'node:child_process';
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, relative, resolve } from 'node:path';

const jsDir = resolve(import.meta.dir, '../js');
const sourceDir = join(jsDir, 'src');

function instrumentSources(directory, instrumenter) {
  const files = new Map();
  for (const entry of readdirSync(sourceDir, {
    recursive: true,
    withFileTypes: true,
  })) {
    if (!entry.isFile() || !entry.name.endsWith('.js')) {
      continue;
    }
    const path = join(entry.parentPath, entry.name);
    const name = relative(sourceDir, path);
    if (smoke && !smokeFiles.includes(name)) {
      continue;
    }
    const output = join(directory, 'instrumented', name);
    const contents = instrumenter.instrumentSync(
      readFileSync(path, 'utf8'),
      path
    );
    mkdirSync(dirname(output), { recursive: true });
    writeFileSync(output, contents);
    files.set(name, {
      statements: instrumenter.lastFileCoverage().statementMap,
      hits: new Set(),
    });
  }
  return files;
}

function collectHits(directory, files) {
  const hitsDir = join(directory, 'hits');
  for (const name of readdirSync(hitsDir)) {
    if (!name.endsWith('.json')) {
      continue;
    }
    const hits = JSON.parse(readFileSync(join(hitsDir, name), 'utf8'));
    for (const [file, statements] of Object.entries(hits)) {
      for (const statement of statements) {
        files.get(file).hits.add(statement);
      }
    }
  }
}

function lcov(files) {
  const records = [];
  for (const file of [...files.keys()].sort()) {
    const { statements, hits } = files.get(file);
    const lines = new Map();
    for (const [id, { start }] of Object.entries(statements)) {
      lines.set(start.line, hits.has(id) || lines.get(start.line) || false);
    }
    if (!lines.size) {
      continue;
    }
    const rows = [...lines].sort(([first], [second]) => first - second);
    records.push(
      'TN:',
      `SF:src/${file}`,
      ...rows.map(([line, hit]) => `DA:${line},${Number(hit)}`),
      `LF:${lines.size}`,
      `LH:${rows.filter(([, hit]) => hit).length}`,
      'end_of_record'
    );
  }
  return `${records.join('\n')}\n`;
}

const [reportPath, ...testArgs] = process.argv.slice(2);
// The nested plumbing test only needs one native module and one CLI module.
// Keep the full CI denominator independent of inherited environment settings.
const smoke = testArgs[0] === '--smoke';
const smokeFiles = [join('lib', 'command-builder.js'), join('bin', 'cli.js')];
if (smoke) {
  testArgs.shift();
}
if (!reportPath) {
  console.error(
    'Usage: bun scripts/measure-js-coverage.mjs <report.lcov> [test options]'
  );
  process.exit(2);
}

const { createInstrumenter } = await import(
  Bun.resolveSync('istanbul-lib-instrument', jsDir)
);
const workDir = mkdtempSync(join(tmpdir(), 'start-js-coverage-'));
try {
  mkdirSync(join(workDir, 'hits'));
  const files = instrumentSources(
    workDir,
    createInstrumenter({ compact: false })
  );
  const preload = join(import.meta.dir, 'js-coverage-preload.mjs');
  const testPreload = join(import.meta.dir, 'js-test-coverage-preload.mjs');
  // Bun's Windows preload resolver accepts paths. Quote the full option so
  // BUN_OPTIONS passes it as one argument even in checkouts with spaces.
  const childPreload = JSON.stringify(
    `--preload=${process.platform === 'win32' ? preload.replaceAll('\\', '/') : preload}`
  );
  const testRunner = join(import.meta.dir, 'run-js-tests.mjs');
  const result = spawnSync(
    process.execPath,
    [testRunner, `--preload=${testPreload}`, ...testArgs],
    {
      cwd: jsDir,
      stdio: 'inherit',
      env: {
        ...process.env,
        BUN_START_COVERAGE_DIR: workDir,
        BUN_START_COVERAGE_FILES: smoke ? JSON.stringify(smokeFiles) : '',
        BUN_OPTIONS: [process.env.BUN_OPTIONS, childPreload]
          .filter(Boolean)
          .join(' '),
      },
    }
  );
  if (result.error) {
    throw result.error;
  }
  collectHits(workDir, files);
  mkdirSync(dirname(resolve(reportPath)), { recursive: true });
  writeFileSync(reportPath, lcov(files));
  process.exitCode = result.status ?? 1;
} finally {
  rmSync(workDir, { recursive: true, force: true });
}
