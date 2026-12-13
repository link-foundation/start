/**
 * Trace-handoff tests for natural-language mode (issue #284): with
 * handoffTrace enabled the second target's request carries the first target's
 * compact trace as a system message before the user task message; with it
 * disabled the request shape is unchanged. These live in a sibling module
 * because test/natural-language-mode.js sits at the line cap enforced by
 * check-file-size.
 */

const { describe, it, expect, afterEach } = require('bun:test');
const fs = require('fs');
const os = require('os');
const path = require('path');

const { runNaturalLanguageMode } = require('../src/lib/natural-language-mode');

function tempDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'nl-handoff-'));
}

describe('natural-language-mode handoffTrace', () => {
  const realFetch = globalThis.fetch;
  afterEach(() => {
    globalThis.fetch = realFetch;
  });

  const toolCall = (id, name, args) => ({
    id,
    type: 'function',
    function: { name, arguments: JSON.stringify(args) },
  });

  // Each agent target plans one tool call, then settles with a final answer on
  // the next round; every request payload is recorded for assertions.
  function fakeTargets(payloads) {
    return async (url, init) => {
      const payload = JSON.parse(init.body);
      payloads.push(payload);
      const answered = payload.messages.some((m) => m.role === 'assistant');
      if (!answered) {
        const call =
          payload.model === 'formal-ai'
            ? toolCall('f1', 'write_file', { path: 'note.txt', content: 'ran' })
            : toolCall('q1', 'read_file', { path: 'note.txt' });
        return new Response(
          JSON.stringify({
            choices: [
              {
                message: { role: 'assistant', content: '', tool_calls: [call] },
                finish_reason: 'tool_calls',
              },
            ],
          }),
          { status: 200, headers: { 'content-type': 'application/json' } }
        );
      }
      const content =
        payload.model === 'formal-ai'
          ? 'formal-ai wrote note.txt'
          : 'qwen double-checked';
      return new Response(
        JSON.stringify({
          choices: [
            { message: { role: 'assistant', content }, finish_reason: 'stop' },
          ],
        }),
        { status: 200, headers: { 'content-type': 'application/json' } }
      );
    };
  }

  function handoffConfig(tmp, logDir, extra) {
    return {
      enabled: true,
      targets: ['formal-ai', 'qwen'],
      agentTargets: ['formal-ai', 'qwen'],
      logDir,
      formalAiBaseUrl: 'http://formal-ai.test/v1',
      qwenBaseUrl: 'http://qwen.test/v1',
      timeoutMs: 5000,
      ...extra,
    };
  }

  it('hands the first target trace to the second target as a system message', async () => {
    const tmp = tempDir();
    const logDir = tempDir();
    const payloads = [];
    globalThis.fetch = fakeTargets(payloads);
    const summary = await runNaturalLanguageMode({
      request: 'write note.txt',
      config: handoffConfig(tmp, logDir, { handoffTrace: true }),
      cwd: tmp,
    });
    expect(summary.succeeded).toBe(true);
    // The second target's first request: the trace system message comes first,
    // before the user task message.
    const second = payloads.find(
      (p) => p.model === 'qwen' && p.messages[0]?.role === 'system'
    );
    expect(second).toBeDefined();
    const trace = second.messages[0].content;
    // Every executed tool call of the previous target with its status.
    expect(trace).toContain('write_file');
    expect(trace).toContain('ok');
    // The previous target's final answer, truncated to a reasonable length.
    expect(trace).toContain('formal-ai wrote note.txt');
    // The do-not-recheck instruction.
    expect(trace).toContain('Do not recheck');
    // The user task message follows the trace.
    expect(second.messages[1].role).toBe('user');
    expect(second.messages[1].content).toBe('write note.txt');
    fs.rmSync(tmp, { recursive: true, force: true });
    fs.rmSync(logDir, { recursive: true, force: true });
  });

  it('leaves the request unchanged when handoffTrace is disabled', async () => {
    const tmp = tempDir();
    const logDir = tempDir();
    const payloads = [];
    globalThis.fetch = fakeTargets(payloads);
    const summary = await runNaturalLanguageMode({
      request: 'write note.txt',
      config: handoffConfig(tmp, logDir, {}),
      cwd: tmp,
    });
    expect(summary.succeeded).toBe(true);
    // No request carries a system message: the plain request shape is kept.
    for (const payload of payloads) {
      expect(payload.messages.some((m) => m.role === 'system')).toBe(false);
    }
    // The second target's first request is exactly the user task message.
    const second = payloads.find(
      (p) => p.model === 'qwen' && p.messages[0]?.role === 'user'
    );
    expect(second.messages).toEqual([
      { role: 'user', content: 'write note.txt' },
    ]);
    fs.rmSync(tmp, { recursive: true, force: true });
    fs.rmSync(logDir, { recursive: true, force: true });
  });
});
