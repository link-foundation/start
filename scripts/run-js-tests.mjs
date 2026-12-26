#!/usr/bin/env bun
import { spawnSync } from 'child_process';
import { existsSync, readdirSync, statSync } from 'fs';
import { dirname, join, relative } from 'path';
import { fileURLToPath, pathToFileURL } from 'url';

const scriptsDir = dirname(fileURLToPath(import.meta.url));
const root = join(scriptsDir, '..');
const jsDir = join(root, 'js');
const testDir = join(jsDir, 'test');
const DEFAULT_TEST_TIMEOUT_MS = '30000';

// A child of a regular file cannot exist even if a user installed a
// commander in the temp folder. Apply these to children and direct tests
// alike, including coverage runs that supply their own --preload.
export const offlineAiEnv = Object.freeze({
  START_NL_MODE: '0',
  START_NL_AGENT_COMMANDER: join(process.execPath, 'offline'),
  START_NL_OPENCODE_CONFIG: join(process.execPath, 'offline.json'),
});

const flagsWithValues = new Set([
  '--bail',
  '--coverage-dir',
  '--coverage-reporter',
  '--max-concurrency',
  '--path-ignore-patterns',
  '--reporter',
  '--reporter-outfile',
  '--rerun-each',
  '--retry',
  '--seed',
  '--test-name-pattern',
  '--timeout',
  '-t',
]);

function collectTests(dir) {
  return readdirSync(dir, { withFileTypes: true })
    .flatMap((entry) => {
      const absolute = join(dir, entry.name);
      if (entry.isDirectory()) {
        // Preloads and shared fixtures run through the suites that use them.
        return ['setup', 'fixtures'].includes(entry.name)
          ? []
          : collectTests(absolute);
      }
      if (!entry.isFile() || !/\.(js|mjs)$/.test(entry.name)) {
        return [];
      }
      return `./${relative(jsDir, absolute)}`;
    })
    .sort();
}

function hasPattern(args) {
  let expectingValue = false;
  for (const arg of args) {
    if (expectingValue) {
      expectingValue = false;
      continue;
    }
    if (arg === '--') {
      return true;
    }
    if (flagsWithValues.has(arg)) {
      expectingValue = true;
      continue;
    }
    if (arg.startsWith('-')) {
      continue;
    }
    return true;
  }
  return false;
}

function normalizePathArg(arg) {
  const absolute = join(jsDir, arg);
  if (!existsSync(absolute)) {
    return [arg];
  }
  const stat = statSync(absolute);
  if (stat.isDirectory()) {
    return collectTests(absolute);
  }
  return [`./${relative(jsDir, absolute)}`];
}

function normalizeUserArgs(args) {
  const normalized = [];
  let expectingValue = false;
  for (const arg of args) {
    if (expectingValue) {
      normalized.push(arg);
      expectingValue = false;
      continue;
    }
    if (flagsWithValues.has(arg)) {
      normalized.push(arg);
      expectingValue = true;
      continue;
    }
    if (arg.startsWith('-') || arg.startsWith('/')) {
      normalized.push(arg);
      continue;
    }
    normalized.push(...normalizePathArg(arg));
  }
  return normalized;
}

// Bun has no short timeout flag: `-t` is `--test-name-pattern`. Counting it
// as a timeout dropped the 30s default for `-t <pattern>` runs (#234).
export function hasExplicitTimeout(args) {
  for (const arg of args) {
    if (arg === '--') {
      return false;
    }
    if (arg === '--timeout' || arg.startsWith('--timeout=')) {
      return true;
    }
  }
  return false;
}

export function applyDefaultTimeout(args) {
  if (hasExplicitTimeout(args)) {
    return args;
  }
  return ['--timeout', DEFAULT_TEST_TIMEOUT_MS, ...args];
}

function run() {
  const userArgs = process.argv.slice(2);
  const normalizedUserArgs = normalizeUserArgs(userArgs);
  const effectiveUserArgs = applyDefaultTimeout(normalizedUserArgs);
  const testFiles = hasPattern(userArgs) ? [] : collectTests(testDir);
  const bun = process.versions.bun ? process.execPath : 'bun';
  // The test preload disables automatic AI dispatch. Never enable the
  // interactive, single-case integration test through the package runner.
  const result = spawnSync(bun, ['test', ...effectiveUserArgs, ...testFiles], {
    cwd: jsDir,
    stdio: 'inherit',
    env: {
      ...process.env,
      ...offlineAiEnv,
      START_FORMAL_AI_E2E: '0',
    },
  });

  if (result.error) {
    console.error(result.error.message);
    process.exit(1);
  }

  process.exit(result.status ?? 1);
}

if (
  process.argv[1] &&
  import.meta.url === pathToFileURL(process.argv[1]).href
) {
  run();
}
