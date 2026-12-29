#!/usr/bin/env bun

/**
 * Detect code changes for CI/CD pipeline
 *
 * This script detects what types of files have changed between two commits
 * and outputs the results for use in GitHub Actions workflow conditions.
 *
 * Key behavior:
 * - For PRs: compares PR head against the merge base
 * - For pushes: includes intervening failed main pushes when a successful ancestor is available
 * - Excludes certain folders and file types from "code changes" detection
 *
 * Excluded from code changes (don't require changelog fragments):
 * - Markdown files (*.md) in any folder
 * - rust/changelog.d/ folder (changelog fragments)
 * - .changeset/ folder (JS changesets)
 * - docs/ folder (documentation)
 * - experiments/ folder (experimental scripts)
 * - examples/ folder (example scripts)
 *
 * Usage:
 *   bun scripts/detect-code-changes.mjs
 *
 * Environment variables (set by GitHub Actions):
 *   - GITHUB_EVENT_NAME: 'pull_request' or 'push'
 *   - GITHUB_BASE_SHA: Base commit SHA for PR or push
 *   - GITHUB_HEAD_SHA: Head commit SHA for PR or push
 *
 * Outputs (written to GITHUB_OUTPUT):
 *   - compare-base: verified push ancestor or supplied event base
 *   - rs-changed: 'true' if any .rs files changed (rust/ folder)
 *   - toml-changed: 'true' if any .toml files changed
 *   - js-changed: 'true' if any .js files changed (js/ folder)
 *   - mjs-changed: 'true' if any .mjs files changed
 *   - package-changed: 'true' if package.json changed
 *   - docs-changed: 'true' if any .md files changed
 *   - workflow-changed: 'true' if any workflows or composite actions changed
 *   - any-rust-code-changed: 'true' if any Rust code files changed
 *   - any-js-code-changed: 'true' if any JS code files changed
 *   - any-code-changed: 'true' if any code files changed (excludes docs, rust/changelog.d, experiments, examples)
 */

import { execFileSync } from 'child_process';
import { appendFileSync } from 'fs';
import { pushComparisonBase } from './push-comparison.mjs';

/**
 * Write output to GitHub Actions output file
 * @param {string} name - Output name
 * @param {string} value - Output value
 */
function setOutput(name, value) {
  const outputFile = process.env.GITHUB_OUTPUT;
  if (outputFile) {
    appendFileSync(outputFile, `${name}=${value}\n`);
  }
  console.log(`${name}=${value}`);
}

/**
 * Get the list of changed files between two commits
 * @returns {Promise<string[]>} Array of changed file paths
 */
async function getChangedFiles() {
  const {
    GITHUB_EVENT_NAME: event,
    GITHUB_BASE_SHA: base,
    GITHUB_HEAD_SHA: head,
  } = process.env;
  const git = (...args) =>
    execFileSync('git', args, { encoding: 'utf8' }).split('\0').filter(Boolean);
  if (event === 'pull_request' || event === 'push') {
    if (![base, head].every((ref) => /^[a-f0-9]{40}$/i.test(ref || ''))) {
      throw new Error('Change detection needs both commit SHAs');
    }
    if (event === 'push' && /^0+$/.test(base)) {
      return git('ls-tree', '-rz', '--name-only', head);
    }
    const compareBase =
      event === 'push' ? await pushComparisonBase(base, head) : base;
    setOutput('compare-base', compareBase);
    const range =
      event === 'pull_request'
        ? `${base}...${head}`
        : `${compareBase}..${head}`;
    console.log(`Comparing ${range}`);
    // Include both sides of renames across language and documentation paths.
    // CI checks out full history. An unreadable range must fail the job.
    return git('diff', '--no-renames', '--name-only', '-z', range, '--');
  }
  return git(
    'diff-tree',
    '--root',
    '--first-parent',
    '-m',
    '-r',
    '--no-commit-id',
    '--name-only',
    '-z',
    'HEAD'
  );
}

/**
 * Check if a file should be excluded from code changes detection
 * @param {string} filePath - The file path to check
 * @returns {boolean} True if the file should be excluded
 */
function isExcludedFromCodeChanges(filePath) {
  // Exclude markdown files in any folder
  if (filePath.endsWith('.md')) {
    return true;
  }

  // Exclude specific folders from code changes
  const excludedFolders = [
    'rust/changelog.d/',
    '.changeset/',
    'js/.changeset/',
    'docs/',
    'experiments/',
    'examples/',
  ];

  for (const folder of excludedFolders) {
    if (filePath.startsWith(folder)) {
      return true;
    }
  }

  return false;
}

/**
 * Main function to detect changes
 */
async function detectChanges() {
  console.log('Detecting file changes for CI/CD...\n');

  const changedFiles = await getChangedFiles();

  console.log('Changed files:');
  if (changedFiles.length === 0) {
    console.log('  (none)');
  } else {
    changedFiles.forEach((file) => console.log(`  ${JSON.stringify(file)}`));
  }
  console.log('');

  // Detect .rs file changes (Rust source in rust/ folder)
  const rsChanged = changedFiles.some(
    (file) => file.endsWith('.rs') && file.startsWith('rust/')
  );
  setOutput('rs-changed', rsChanged ? 'true' : 'false');

  // Detect .toml file changes (Cargo.toml in rust/ folder)
  const tomlChanged = changedFiles.some(
    (file) => file.endsWith('.toml') && file.startsWith('rust/')
  );
  setOutput('toml-changed', tomlChanged ? 'true' : 'false');

  // Detect .js file changes (JS source in js/ folder)
  const jsChanged = changedFiles.some(
    (file) =>
      (file.endsWith('.js') || file.endsWith('.cjs')) && file.startsWith('js/')
  );
  setOutput('js-changed', jsChanged ? 'true' : 'false');

  // Detect .mjs file changes (scripts in any folder)
  const mjsChanged = changedFiles.some((file) => file.endsWith('.mjs'));
  setOutput('mjs-changed', mjsChanged ? 'true' : 'false');

  // Detect package.json changes (in js/ folder)
  const packageChanged = changedFiles.some(
    (file) => file === 'js/package.json'
  );
  setOutput('package-changed', packageChanged ? 'true' : 'false');

  // Detect documentation changes (any .md file)
  const docsChanged = changedFiles.some((file) => file.endsWith('.md'));
  setOutput('docs-changed', docsChanged ? 'true' : 'false');

  // Detect workflow changes
  const workflowChanged = changedFiles.some(
    (file) =>
      file.startsWith('.github/workflows/') ||
      file.startsWith('.github/actions/')
  );
  setOutput('workflow-changed', workflowChanged ? 'true' : 'false');

  // Detect code changes (excluding docs, rust/changelog.d, experiments, examples folders, and markdown files)
  const codeChangedFiles = changedFiles.filter(
    (file) => !isExcludedFromCodeChanges(file)
  );

  console.log('\nFiles considered as code changes:');
  if (codeChangedFiles.length === 0) {
    console.log('  (none)');
  } else {
    codeChangedFiles.forEach((file) =>
      console.log(`  ${JSON.stringify(file)}`)
    );
  }
  console.log('');

  // Check if any Rust code files changed
  const rustCodePattern = /^rust\/.*\.(rs|toml|lino)$/;
  const anyRustCodeChanged = codeChangedFiles.some((file) =>
    rustCodePattern.test(file)
  );
  setOutput('any-rust-code-changed', anyRustCodeChanged ? 'true' : 'false');

  // Check if any JS code files changed
  const jsCodePattern = /^js\/.*\.(js|cjs|mjs|json|lino)$/;
  const anyJsCodeChanged = codeChangedFiles.some((file) =>
    jsCodePattern.test(file)
  );
  setOutput('any-js-code-changed', anyJsCodeChanged ? 'true' : 'false');

  // Check if any code files changed (.rs, .toml, .mjs, .js, .yml, .yaml, or workflow files)
  const codePattern =
    /\.(rs|toml|mjs|js|cjs|json|lino|yml|yaml)$|\.github\/workflows\//;
  const codeChanged = codeChangedFiles.some((file) => codePattern.test(file));
  setOutput('any-code-changed', codeChanged ? 'true' : 'false');

  console.log('\nChange detection completed.');
}

// Run the detection
await detectChanges();
