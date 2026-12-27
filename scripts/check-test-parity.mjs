#!/usr/bin/env bun
/** Secondary diagnostic only: feature evidence and shared goldens enforce parity. */
import { readdirSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { minimumRustTestCount } from './parity-threshold.mjs';

const root = fileURLToPath(new URL('..', import.meta.url));
function count(directory, extensions, pattern) {
  return readdirSync(directory, { withFileTypes: true }).reduce(
    (total, entry) => {
      const path = resolve(directory, entry.name);
      if (entry.isDirectory()) {
        return ['target', 'node_modules', 'setup', 'fixtures'].includes(
          entry.name
        )
          ? total
          : total + count(path, extensions, pattern);
      }
      return (
        total +
        (extensions.some((suffix) => path.endsWith(suffix))
          ? [...readFileSync(path, 'utf8').matchAll(pattern)].length
          : 0)
      );
    },
    0
  );
}
const javascript = count(
  resolve(root, 'js/test'),
  ['.js', '.mjs'],
  /^\s*(?:it|test)\s*\(/gm
);
const rust = count(resolve(root, 'rust'), ['.rs'], /^\s*#\[test\]/gm);
const minimum = Math.ceil(minimumRustTestCount(javascript));
console.log(
  JSON.stringify({
    javascript,
    rust,
    minimum,
    ratio: javascript ? rust / javascript : null,
  })
);
if (!javascript || !rust) {
  console.error('::error::Test inventory missing for one or both languages.');
  process.exitCode = 1;
} else if (rust < minimum) {
  console.log(
    `::notice::Counted ${rust} Rust and ${javascript} JavaScript test declarations (reference ${minimum}). Review feature evidence and shared goldens. Counts alone cannot establish parity.`
  );
}
