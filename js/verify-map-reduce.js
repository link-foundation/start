// Verification: recursive map-reduce summarization engages on the latest
// biggest recorded task under natural-language-data and produces a complete
// summary. The full recorded run content of that task is the summarization
// source; map-reduce engagement is measured by counting the summarizer
// calls, the per-call input length, and the completeness of the result.
import { readFileSync } from 'node:fs';
import { summarizeContent } from './src/lib/natural-language-summary.js';

const taskDir =
  '/home/konard/Archive/tmp/opencode/natural-language-data/' +
  'in-home-konard-archive-formal-ai-fix-the-failure-mode-where-the-agent-composes-a-plan-or-suggestion-instead-of-executing-a-_-commit-only-and-report-the-push-is-gated-report-the-investigation-findings-the-change-made-the-commit-hash-and-the-push-outcome';
const sourcePath =
  process.argv[2] ??
  `${taskDir}/2026-12-14T08-57-58-842Z-0d0fec85-3cb6-459e-825c-f70e444b2eed.run-record.txt`;
// The biggest raw log of this task is 303 MiB and exceeds the runtime heap
// when split; the recorded run content is the chain's summarization source.
const maxInputChars = Number(process.argv[3] ?? 2_000_000);

const content = readFileSync(sourcePath, 'utf8');
console.log(`source: ${sourcePath}`);
console.log(`source length: ${content.length} chars`);

let calls = 0;
let maxInputLength = 0;
let overBudget = 0;
const result = await summarizeContent(content, {
  config: {},
  summarize: (text) => {
    calls += 1;
    const length = String(text ?? '').length;
    maxInputLength = Math.max(maxInputLength, length);
    if (length > maxInputChars) {
      overBudget += 1;
    }
    return { ok: true, text: `[summary of ${length} chars]` };
  },
});

console.log(`summarize calls: ${calls}`);
console.log(`max input length per call: ${maxInputLength}`);
console.log(`calls over budget (${maxInputChars} chars): ${overBudget}`);
console.log(`result ok: ${result.ok}`);
console.log(`result text: ${result.text}`);
console.log(
  `map-reduce engaged (multiple recursive calls, all within budget, complete summary): ${
    calls > 1 && overBudget === 0 && result.ok === true
  }`
);
