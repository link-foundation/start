#!/usr/bin/env bun

/**
 * Check broken links against the Wayback Machine (web.archive.org)
 *
 * This script reads the lychee link checker output (markdown format),
 * extracts broken URLs, and checks each one against the Wayback Machine API.
 * It then outputs a report with:
 * - Links that have a web archive version (with suggestion to replace)
 * - Links that have no web archive version (clearly marked as unrecoverable)
 *
 * Usage:
 *   bun scripts/check-web-archive.mjs
 *
 * Environment variables:
 *   - LYCHEE_OUTPUT: Path to lychee markdown output file (default: lychee/out.md)
 *   - RECOVERED_URLS: Path to a file listing URLs the re-check
 *     (scripts/recheck-broken-links.mjs) found healthy after lychee got no
 *     answer (default: lychee/recovered.txt). Listed URLs are skipped; a
 *     missing file skips nothing.
 *
 * GitHub Actions outputs:
 *   - all_archived: 'true' if all broken links have a web archive version
 *
 * Exit codes:
 *   - 0: All broken links have web archive versions (or no broken links)
 *   - 1: Some broken links have no web archive version, or lychee reported an
 *        error that has no http(s) URL to look up (missing local file, ...)
 */

import { readFileSync, appendFileSync, existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import { failureEntries, validateReport } from './lychee-report.mjs';
export { extractErrorsSection } from './lychee-report.mjs';

const WAYBACK_API = 'https://archive.org/wayback/available?url=';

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
 * Extract broken links from lychee markdown output.
 * Lychee markdown format includes lines like:
 *   * [404] https://example.com/broken-link
 *   * [ERROR] <file:///repo/missing.yml> | File not found
 * @param {string} content - The markdown content from lychee
 * @returns {{urls: string[], others: string[]}} Broken http(s) URLs, and broken
 *   links that cannot be looked up in the Wayback Machine (local files,
 *   unresolvable root-relative links, ...)
 */
export function extractBrokenLinks(content) {
  const urls = [];
  const others = [];
  for (const { url: link } of failureEntries(content)) {
    if (/^https?:\/\//i.test(link)) {
      if (!urls.includes(link)) {
        urls.push(link);
      }
    } else if (!others.includes(link)) {
      others.push(link);
    }
  }

  return { urls, others };
}

/**
 * Extract broken http(s) URLs from lychee markdown output.
 * @param {string} content - The markdown content from lychee
 * @returns {string[]} Array of broken URLs
 */
export function extractBrokenUrls(content) {
  return extractBrokenLinks(content).urls;
}

/**
 * Drop URLs the re-check found healthy. A URL that never answered lychee but
 * answers the re-check is not a broken link; keeping it in this report would
 * send a healthy URL to the Wayback Machine and fail the job on it.
 * @param {string[]} urls - Broken http(s) URLs extracted from the lychee report
 * @param {string} recoveredText - Contents of the recheck output file, one URL per line
 * @returns {{remaining: string[], recovered: string[]}}
 */
export function splitRecoveredUrls(urls, recoveredText) {
  const recoveredSet = new Set(
    (recoveredText || '')
      .split('\n')
      .map((line) => line.trim())
      .filter(Boolean)
  );

  return {
    remaining: urls.filter((url) => !recoveredSet.has(url)),
    recovered: urls.filter((url) => recoveredSet.has(url)),
  };
}

/**
 * Check if a URL has an archived version in the Wayback Machine
 * Uses the Wayback Machine Availability API:
 * https://archive.org/help/wayback_api.php
 * @param {string} url - The URL to check
 * @returns {Promise<{available: boolean, archiveUrl: string|null, timestamp: string|null}>}
 */
export async function checkWaybackMachine(url, request = globalThis.fetch) {
  const apiUrl = `${WAYBACK_API}${encodeURIComponent(url)}`;

  const controller = new AbortController();
  const timeoutId = globalThis.setTimeout(() => controller.abort(), 10000);

  try {
    const response = await request(apiUrl, {
      headers: {
        'User-Agent': 'broken-link-checker/1.0 (GitHub Actions CI)',
      },
      signal: controller.signal,
    });

    if (!response.ok) {
      await response.body?.cancel();
      throw new Error(`HTTP ${response.status}`);
    }

    const data = await response.json();

    if (
      !data?.archived_snapshots ||
      typeof data.archived_snapshots !== 'object' ||
      Array.isArray(data.archived_snapshots)
    ) {
      throw new Error('Malformed Wayback response');
    }
    if (data.archived_snapshots.closest?.available === true) {
      const snapshot = data.archived_snapshots.closest;
      if (
        !/^https?:\/\//.test(snapshot.url) ||
        typeof snapshot.timestamp !== 'string'
      ) {
        throw new Error('Malformed snapshot');
      }
      const archiveUrl = snapshot.url.replace(/^http:\/\//, 'https://');
      return {
        available: true,
        archiveUrl,
        timestamp: snapshot.timestamp,
      };
    }

    return { available: false, archiveUrl: null, timestamp: null };
  } catch (error) {
    return { available: false, error: error.message };
  } finally {
    globalThis.clearTimeout(timeoutId);
  }
}

/**
 * Render a Wayback Machine timestamp (YYYYMMDDHHmmss) as a readable date
 * @param {string} timestamp - e.g. "20231015143022"
 * @returns {string} Date formatted as YYYY-MM-DD
 */
function formatTimestamp(timestamp) {
  if (!timestamp || timestamp.length < 8) {
    return timestamp;
  }
  const year = timestamp.slice(0, 4);
  const month = timestamp.slice(4, 6);
  const day = timestamp.slice(6, 8);
  return `${year}-${month}-${day}`;
}

/**
 * Report lychee errors that have no http(s) URL to look up in the Wayback
 * Machine. Local files and unresolvable root-relative links have no archived
 * equivalent, so they can never be `all_archived` and always fail the check.
 * @param {string[]} unarchivableLinks - Broken links that are not http(s) URLs
 */
function reportUnarchivableLinks(unarchivableLinks) {
  if (unarchivableLinks.length === 0) {
    return;
  }

  console.log(
    `✗ ${unarchivableLinks.length} broken link(s) cannot be checked against the Web Archive:`
  );
  for (const link of unarchivableLinks) {
    console.log(`  ${link}`);
    console.log(
      '::error title=Broken link - not recoverable from the Web Archive::' +
        `Broken link detected: ${link}\n` +
        'It is not an http(s) URL (missing file, unresolvable relative link, ...),\n' +
        'so the Wayback Machine cannot provide a fallback.\n' +
        'How to fix: correct the path, restore the missing file, or pass --root-dir\n' +
        'to lychee so root-relative links resolve.'
    );
  }
  console.log('');
}

/**
 * Report broken links that have a Wayback Machine snapshot as suggestions
 * @param {Array<{url: string, archiveUrl: string, date: string}>} withArchive - Archived links
 */
function reportArchivedLinks(withArchive) {
  if (withArchive.length === 0) {
    return;
  }

  console.log(
    `✓ ${withArchive.length} broken link(s) have Web Archive versions - consider replacing:`
  );
  for (const { url, archiveUrl, date } of withArchive) {
    console.log(`  Original: ${url}`);
    console.log(`  Archive (${date}): ${archiveUrl}`);
    console.log('');
  }

  // Print GitHub Actions annotations as suggestions (one per link)
  for (const { url, archiveUrl, date } of withArchive) {
    console.log(
      `::notice title=Broken link - Web Archive available (${date})::` +
        `Broken link detected: ${url}\n` +
        `A Web Archive snapshot from ${date} is available.\n` +
        `Suggested fix: replace the broken link with the archived version:\n` +
        `  ${archiveUrl}`
    );
  }
}

/**
 * Report broken links that have no Wayback Machine snapshot as errors
 * @param {string[]} withoutArchive - Broken URLs with no archived version
 */
function reportUnarchivedUrls(withoutArchive) {
  if (withoutArchive.length === 0) {
    return;
  }

  console.log(
    `✗ ${withoutArchive.length} broken link(s) have NO Web Archive version:`
  );
  for (const url of withoutArchive) {
    console.log(`  ${url}`);
  }
  console.log('');

  // Print GitHub Actions annotations as errors (one per link)
  for (const url of withoutArchive) {
    console.log(
      `::error title=Broken link - No Web Archive fallback::` +
        `Broken link detected: ${url}\n` +
        `No archived version was found in the Wayback Machine.\n` +
        `How to fix:\n` +
        `  1. Find an updated URL for the same or equivalent content and replace the link.\n` +
        `  2. Remove the link if the content is no longer relevant.\n` +
        `  3. Add the URL to .lycheeignore if it is a known false positive (e.g. localhost, example.com).`
    );
  }
}

/**
 * Main function
 */
async function main() {
  const lycheeOutput = process.env.LYCHEE_OUTPUT || 'lychee/out.md';

  console.log('=== Web Archive Fallback Check ===\n');
  console.log(`Reading lychee output from: ${lycheeOutput}\n`);

  const content = readFileSync(lycheeOutput, 'utf-8');
  validateReport(content, process.env.LYCHEE_EXIT_CODE);
  const { urls: extractedUrls, others: unarchivableLinks } =
    extractBrokenLinks(content);

  const recoveredFile = process.env.RECOVERED_URLS || 'lychee/recovered.txt';
  const recoveredText = existsSync(recoveredFile)
    ? readFileSync(recoveredFile, 'utf-8')
    : '';
  const { remaining: brokenUrls, recovered: recheckedHealthy } =
    splitRecoveredUrls(extractedUrls, recoveredText);

  for (const url of recheckedHealthy) {
    console.log(
      `✓ ${url} never answered lychee but answers the re-check -- not broken`
    );
  }

  reportUnarchivableLinks(unarchivableLinks);

  if (brokenUrls.length === 0) {
    console.log('No broken URLs found in lychee output.');
    const clean = unarchivableLinks.length === 0;
    setOutput('all_archived', clean ? 'true' : 'false');
    process.exit(clean ? 0 : 1);
  }

  console.log(
    `Found ${brokenUrls.length} broken URL(s). Checking Web Archive...\n`
  );

  const withArchive = [];
  const withoutArchive = [];
  let unknown = 0;

  for (const url of brokenUrls) {
    console.log(`Checking: ${url}`);
    const result = await checkWaybackMachine(url);

    if (result.error) {
      unknown++;
      console.error(
        `::error::Archive lookup failed for ${url} (${result.error}). Retry after service recovery.`
      );
    } else if (result.available) {
      const date = formatTimestamp(result.timestamp);
      console.log(`  ✓ Archived on ${date}: ${result.archiveUrl}`);
      withArchive.push({ url, archiveUrl: result.archiveUrl, date });
    } else {
      console.log('  ✗ Not found in Web Archive');
      withoutArchive.push(url);
    }

    // Small delay to avoid rate-limiting the Wayback API
    await new Promise((resolve) => globalThis.setTimeout(resolve, 500));
  }

  console.log('\n=== Web Archive Check Summary ===\n');

  reportArchivedLinks(withArchive);
  reportUnarchivedUrls(withoutArchive);

  const allArchived =
    unknown === 0 &&
    withoutArchive.length === 0 &&
    unarchivableLinks.length === 0;
  setOutput('all_archived', allArchived ? 'true' : 'false');

  if (!allArchived) {
    console.log(
      '\nAction required: Fix or remove the broken links listed above.'
    );
    console.log(
      'For links with Web Archive versions, you can replace them with the suggested archive.org URLs.'
    );
    process.exit(1);
  } else {
    console.log(
      '\nAll broken links have Web Archive versions. Consider replacing them with the suggested archive.org URLs.'
    );
    process.exit(0);
  }
}

const isDirectExecution =
  process.argv[1] &&
  fileURLToPath(import.meta.url) === path.resolve(process.argv[1]);

if (isDirectExecution) {
  main().catch((error) => {
    setOutput('all_archived', 'false');
    console.error('Archive check failed:', error.message);
    process.exit(1);
  });
}
