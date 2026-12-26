// Bounded offline reproduction of recursive reduction on a multi-command log.
import assert from 'node:assert/strict';

import { summarizeContent } from '../js/src/lib/natural-language-summary.js';

const content = '### read\n$ cat README.md\nfile contents\n'.repeat(200);
const summaryInputBudget = 256;
let calls = 0;
const result = await summarizeContent(content, {
  config: { summaryInputBudget },
  summarize(text) {
    calls += 1;
    assert.ok(text.length > 0 && text.length <= summaryInputBudget);
    return { ok: true, text: 'Read README.md' };
  },
});

assert.equal(result.ok, true);
assert.equal(result.text, 'Read README.md');
assert.ok(calls > 1);
console.log(`Completed ${calls} bounded offline summary requests`);
