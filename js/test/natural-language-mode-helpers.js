// Shared helpers for the natural-language-mode test suites. Extracted from
// natural-language-mode.js to keep every test file under the 1000-line guard.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { describe } from 'bun:test';

export function tempDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'nl-mode-'));
}

export function cleanup(dir) {
  fs.rmSync(dir, { recursive: true, force: true });
}

export const plainConfig = (logDir) => ({
  enabled: true,
  logDir,
  formalAiBaseUrl: null,
  qwenBaseUrl: null,
});

// Shared config for the two-target integration scenarios: both agent targets
// configured, logs in the given folder, bounded request timeouts.
export const agentConfig = (logDir, targets = ['formal-ai', 'qwen']) => ({
  enabled: true,
  targets,
  agentTargets: targets,
  logDir,
  formalAiBaseUrl: 'http://formal-ai.test/v1',
  qwenBaseUrl: 'http://qwen.test/v1',
  timeoutMs: 5000,
});

// A single-tool-call chat response: one assistant message planning one call.
export const jsonResponse = (body) =>
  new Response(JSON.stringify(body), {
    status: 200,
    headers: { 'content-type': 'application/json' },
  });
export const toolCallResponse = (id, name, args, content = '') =>
  jsonResponse({
    choices: [
      {
        message: {
          role: 'assistant',
          content,
          tool_calls: [
            {
              id,
              type: 'function',
              function: { name, arguments: JSON.stringify(args) },
            },
          ],
        },
        finish_reason: 'tool_calls',
      },
    ],
  });

// A stop-round chat response: the assistant's final answer, no tool calls.
export const stopResponse = (content) =>
  jsonResponse({
    choices: [
      { message: { role: 'assistant', content }, finish_reason: 'stop' },
    ],
  });

// Shell runs via `/bin/sh`, absent on Windows: POSIX tests skip there.
export const posix = process.platform === 'win32' ? describe.skip : describe;
