#!/usr/bin/env bun

/**
 * Check for files exceeding the maximum allowed line count
 * Exits with error code 1 if any files exceed the limit
 *
 * Usage: bun scripts/check-file-size.mjs [--type <js|rust>]
 */

import { readdir, readFile } from 'fs/promises';
import { join, relative, sep } from 'path';

// Parse command line arguments
const args = process.argv.slice(2);
let checkType = 'all'; // Default to checking all

for (let i = 0; i < args.length; i++) {
  if (args[i] === '--type' && args[i + 1]) {
    checkType = args[i + 1];
    i++;
  }
}

const MAX_LINES = 1000;
const JS_EXTENSIONS = ['.js', '.mjs', '.cjs'];
const RUST_EXTENSIONS = ['.rs'];

// Determine which extensions to check
let FILE_EXTENSIONS;
if (checkType === 'js') {
  FILE_EXTENSIONS = JS_EXTENSIONS;
} else if (checkType === 'rust') {
  FILE_EXTENSIONS = RUST_EXTENSIONS;
} else {
  FILE_EXTENSIONS = [...JS_EXTENSIONS, ...RUST_EXTENSIONS];
}

/**
 * Repository-relative path with forward slashes on every platform, so both the
 * exclusion patterns below and the reported violations read the same on
 * Windows as on Linux.
 * @param {string} fullPath
 * @returns {string}
 */
function toRepoRelative(fullPath) {
  return relative(process.cwd(), fullPath).split(sep).join('/');
}

/**
 * Recursively find all JavaScript files in a directory
 * @param {string} dir - Directory to search
 * @param {string[]} filesToExclude - Patterns to exclude
 * @returns {Promise<string[]>} Array of file paths
 */
async function findJavaScriptFiles(dir, filesToExclude = []) {
  const files = [];
  const entries = await readdir(dir, { withFileTypes: true });

  for (const entry of entries) {
    const fullPath = join(dir, entry.name);
    const relativePath = toRepoRelative(fullPath);

    // Skip excluded directories and files
    if (
      filesToExclude.some((pattern) =>
        relativePath.includes(pattern.replace(/\*\*/g, ''))
      )
    ) {
      continue;
    }

    if (entry.isDirectory()) {
      files.push(...(await findJavaScriptFiles(fullPath, filesToExclude)));
    } else if (FILE_EXTENSIONS.some((ext) => entry.name.endsWith(ext))) {
      files.push(fullPath);
    }
  }

  return files;
}

/**
 * Count lines in a file
 * @param {string} filePath - Path to the file
 * @returns {Promise<number>} Number of lines
 */
async function countLines(filePath) {
  const content = await readFile(filePath, 'utf-8');
  return content.split('\n').length;
}

/**
 * Main function
 */
async function main() {
  const excludePatterns = [
    'node_modules',
    'coverage',
    'dist',
    '.git',
    'build',
    'target',
    '.translation', // Local meta-language checkout used by Rust generation
    // Archived investigation evidence: third-party sources and workflow
    // snapshots copied verbatim from other repositories. They are not this
    // repository's source, so the refactoring limit does not apply to them
    // (the same reason eslint.config.mjs and .prettierignore skip dev/).
    'dev/log',
  ];

  const fileTypesStr =
    checkType === 'all'
      ? 'JavaScript and Rust'
      : checkType === 'js'
        ? 'JavaScript'
        : 'Rust';
  console.log(
    `\nChecking ${fileTypesStr} files for maximum ${MAX_LINES} lines...\n`
  );

  const files = await findJavaScriptFiles(process.cwd(), excludePatterns);
  const violations = [];

  for (const file of files) {
    const lineCount = await countLines(file);
    if (lineCount > MAX_LINES) {
      violations.push({
        file: toRepoRelative(file),
        lines: lineCount,
      });
    }
  }

  if (violations.length === 0) {
    console.log('✓ All files are within the line limit\n');
    process.exit(0);
  } else {
    console.error('✗ Found files exceeding the line limit:\n');
    for (const violation of violations) {
      console.error(
        `  ${violation.file}: ${violation.lines} lines (exceeds ${MAX_LINES})`
      );
    }
    console.error(
      `\nPlease refactor these files to be under ${MAX_LINES} lines\n`
    );
    process.exit(1);
  }
}

main().catch((error) => {
  console.error('Error:', error.message);
  if (process.env.DEBUG) {
    console.error('Stack trace:', error.stack);
  }
  process.exit(1);
});
