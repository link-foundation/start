#!/usr/bin/env bun

/**
 * Custom changeset version script that ensures package-lock.json is synchronized
 * with package.json after version bumps.
 *
 * This script:
 * 1. Runs `changeset version` to update package versions
 * 2. Updates the root package version in package-lock.json
 *
 * Uses link-foundation libraries:
 * - use-m: Dynamic package loading without package.json dependencies
 * - command-stream: Modern shell command execution with streaming support
 */

import { loadCommandStream } from './load-command-stream.mjs';
import { syncNpmLockVersion } from './npm-lock-version.mjs';
import { checked } from './release-git.mjs';

// Load use-m dynamically
const { use } = eval(
  await (await fetch('https://unpkg.com/use-m/use.js')).text()
);

// Import command-stream for shell command execution
const { $ } = await loadCommandStream(use);

try {
  console.log('Running changeset version...');
  // checked(): command-stream resolves on a non-zero exit (#234).
  await checked(
    $`bunx --bun --no-install changeset version`,
    'bunx --bun --no-install changeset version'
  );

  console.log('\nSynchronizing package-lock.json...');
  syncNpmLockVersion();

  console.log('\n✅ Version bump complete with synchronized package-lock.json');
} catch (error) {
  console.error('Error during version bump:', error.message);
  if (process.env.DEBUG) {
    console.error('Stack trace:', error.stack);
  }
  process.exit(1);
}
