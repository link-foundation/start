// Reproduce request compaction offline, even on hosts with start-agent installed.
// Run with bun experiments/nl-bounding-repro.mjs.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { runAgentTarget } from '../js/src/lib/natural-language-mode.js';
import {
  cleanup,
  stopResponse,
  tempDir,
  toolCallResponse,
} from '../js/test/fixtures/nl-mode-helpers.js';

const markers = ['alpha', 'bravo', 'charlie', 'delta', 'echo'];
const tmp = tempDir();
const originalFetch = globalThis.fetch;
try {
  for (const marker of markers) {
    fs.writeFileSync(path.join(tmp, marker + '.txt'), marker.repeat(200));
  }
  let calls = 0;
  globalThis.fetch = async () => {
    const marker = markers[calls++];
    return marker
      ? toolCallResponse(String(calls), 'read_file', { path: marker + '.txt' })
      : stopResponse('read every file');
  };
  const agent = await runAgentTarget('http://example.test/v1', 'formal-ai', 'read every file', {
    cwd: tmp,
    timeoutMs: 5000,
    contextBudget: 2000,
    maxRounds: 6,
    agentCommander: { available: false, bin: null, source: 'disabled', hint: '' },
  });
  assert.equal(calls, 6);
  assert.equal(agent.settled, true);
  const text = JSON.stringify(agent.rounds.at(-1).request.messages);
  assert(text.includes('read every file'));
  assert(text.includes('echo'.repeat(20)));
  assert(!text.includes('alpha'.repeat(20)));
  console.log('Six offline rounds preserved the task and newest result.');
} finally {
  globalThis.fetch = originalFetch;
  cleanup(tmp);
}
