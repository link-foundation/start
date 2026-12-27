#!/usr/bin/env bun
/** Shared parsing for the retry and archive steps. Preserve autolinks verbatim. */
import { readFileSync } from 'node:fs';

export function extractErrorsSection(content) {
  const lines = content.split(/\r?\n/);
  if (!lines.some((line) => /^#+\s+.+ per input\s*$/.test(line))) {
    return content;
  }
  let level = 0;
  return lines
    .filter((line) => {
      const heading = /^(#+)\s+(.+?)\s*$/.exec(line);
      if (heading && (!level || heading[1].length <= level)) {
        level = /^(Errors|Timeouts|Unknown) per input$/.test(heading[2])
          ? heading[1].length
          : 0;
      }
      return level > 0;
    })
    .join('\n');
}

export function failureEntries(content) {
  const entries = [];
  for (const line of extractErrorsSection(content).split('\n')) {
    const match =
      /^\s*[*-]\s+\[([^\]]+)\]\s+(?:<([^>]+)>|([^\s<>|]+))(?:\s+\(at [^)]*\))?\s*\|?\s*(.*)$/.exec(
        line
      );
    if (match) {
      const [, marker, bracketed, bare, detail] = match;
      entries.push({
        marker: marker.trim(),
        url: bracketed ?? bare.replace(/[.,;!?)]+$/, ''),
        detail: detail.trim(),
      });
    }
  }
  return entries;
}

// Only exit 2 means link failures eligible for a retry. Require a complete
// summary in Actions, even on exit 0. Older standalone reports lack a summary.
export function validateReport(content, exitCode) {
  const entries = failureEntries(content);
  const counts = {};
  for (const [, key, value] of content.matchAll(
    /^\|[^|\r\n]*\b(Total|Errors|Timeouts|Unknown)[ \t]*\|[ \t]*(\d+)[ \t]*\|[ \t]*\r?$/gm
  )) {
    if (Object.hasOwn(counts, key)) {
      throw new Error('Duplicate lychee summary row');
    }
    counts[key] = Number(value);
  }
  const expected =
    counts.Errors + (counts.Timeouts ?? 0) + (counts.Unknown ?? 0);
  const bullets = extractErrorsSection(content).match(/^\s*[*-]\s+\[/gm) ?? [];
  if (exitCode !== undefined && !['0', '2'].includes(exitCode)) {
    throw new Error(`Lychee scanner failed with exit ${exitCode || 'unknown'}`);
  }
  if (
    entries.length !== bullets.length ||
    (exitCode === undefined && !entries.length && !counts.Total) ||
    (exitCode !== undefined &&
      (exitCode === '2') !== Boolean(entries.length)) ||
    ((exitCode !== undefined || Object.keys(counts).length) &&
      (!counts.Total || expected !== entries.length || expected > counts.Total))
  ) {
    throw new Error('Empty, inconsistent or incomplete lychee report');
  }
}

if (import.meta.main) {
  validateReport(
    readFileSync(process.env.LYCHEE_OUTPUT, 'utf8'),
    process.env.LYCHEE_EXIT_CODE ?? ''
  );
}
