/**
 * Trace-handoff and log-capture tests for natural-language mode (issue #284):
 * with handoffTrace enabled the second target's request carries the first
 * target's compact trace as a system message before the user task message;
 * with it disabled the request shape is unchanged. The per-target log under
 * the natural-language-data capture directory records, in order: system
 * messages once at the top, every prompt, every thinking / reasoning block
 * the model returned (reasoning_content is never lost), every speech, and
 * every command with its output and exit status. These live in a sibling
 * module because test/natural-language-mode.js sits at the line cap enforced
 * by check-file-size.
 */

import { describe, it, expect, afterEach } from 'bun:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { runNaturalLanguageMode } from '../src/lib/natural-language-mode.js';

import {
  buildTrace,
  reasoningTextOf,
} from '../src/lib/natural-language-trace.js';

it('distinguishes a history limit from a timeout during handoff', () => {
  const trace = buildTrace('qwen', { stopReason: 'history-budget' }, '', false);
  expect(trace).toContain('history budget');
  expect(trace).not.toContain('time');
});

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
      // Qwen-style reasoning: the thinking rides in reasoning_content and
      // must be captured in the per-target log, never lost.
      const message = { role: 'assistant', content, finish_reason: 'stop' };
      if (payload.model === 'qwen') {
        message.reasoning_content = 'qwen thought about the note file';
      }
      return new Response(JSON.stringify({ choices: [{ message }] }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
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

describe('natural-language-mode per-target log capture', () => {
  const realFetch = globalThis.fetch;
  afterEach(() => {
    globalThis.fetch = realFetch;
  });

  // A stop-round response carrying Qwen-style reasoning_content.
  const thinkingResponse = (content, reasoning) =>
    new Response(
      JSON.stringify({
        choices: [
          {
            message: {
              role: 'assistant',
              content,
              reasoning_content: reasoning,
            },
            finish_reason: 'stop',
          },
        ],
      }),
      { status: 200, headers: { 'content-type': 'application/json' } }
    );

  it('records system messages once at the top, prompts, thinking, speech and commands', async () => {
    const tmp = tempDir();
    const logDir = tempDir();
    let formalCalls = 0;
    let qwenCalls = 0;
    globalThis.fetch = async (_url, init) => {
      const payload = JSON.parse(init.body);
      if (payload.model === 'formal-ai') {
        formalCalls += 1;
        if (formalCalls === 1) {
          return new Response(
            JSON.stringify({
              choices: [
                {
                  message: {
                    role: 'assistant',
                    content: 'running the command',
                    tool_calls: [
                      {
                        id: 'f1',
                        type: 'function',
                        function: {
                          name: 'run_shell_command',
                          arguments: JSON.stringify({
                            command: 'echo captured',
                          }),
                        },
                      },
                    ],
                  },
                  finish_reason: 'tool_calls',
                },
              ],
            }),
            { status: 200, headers: { 'content-type': 'application/json' } }
          );
        }
        return thinkingResponse(
          'formal-ai finished',
          'formal-ai considered the output'
        );
      }
      // The corrector verifies the work with a tool call of its own: a
      // session that settles with speech but zero tool calls did no work and
      // fails, so the final authority must do work for the command to pass.
      qwenCalls += 1;
      if (qwenCalls === 1) {
        return new Response(
          JSON.stringify({
            choices: [
              {
                message: {
                  role: 'assistant',
                  content: 'verifying the captured output',
                  tool_calls: [
                    {
                      id: 'q1',
                      type: 'function',
                      function: {
                        name: 'run_shell_command',
                        arguments: JSON.stringify({ command: 'echo verified' }),
                      },
                    },
                  ],
                },
                finish_reason: 'tool_calls',
              },
            ],
          }),
          { status: 200, headers: { 'content-type': 'application/json' } }
        );
      }
      return thinkingResponse(
        'qwen double-checked',
        'qwen thought about the note'
      );
    };
    const summary = await runNaturalLanguageMode({
      request: 'run echo captured',
      config: {
        enabled: true,
        targets: ['formal-ai', 'qwen'],
        agentTargets: ['formal-ai', 'qwen'],
        logDir,
        formalAiBaseUrl: 'http://formal-ai.test/v1',
        qwenBaseUrl: 'http://qwen.test/v1',
        timeoutMs: 5000,
        handoffTrace: true,
      },
      cwd: tmp,
    });
    expect(summary.succeeded).toBe(true);
    for (const result of summary.results) {
      const log = fs.readFileSync(result.logPath, 'utf8');
      // The prompt is recorded.
      expect(log).toContain('Request: run echo captured');
      // Speech is recorded (round speech and final speech).
      expect(log).toContain('=== Final speech ===');
    }
    const formal = summary.results.find((r) => r.target === 'formal-ai');
    const formalLog = fs.readFileSync(formal.logPath, 'utf8');
    // The command with its output and exit status is recorded.
    expect(formalLog).toContain('echo captured');
    expect(formalLog).toContain('exit_code');
    expect(formalLog).toContain('captured');
    expect(formalLog).toContain('running the command');
    // The thinking the model returned is recorded, never lost.
    expect(formalLog).toContain(
      'Round thinking: formal-ai considered the output'
    );
    expect(formalLog).toContain('=== Thinking ===');
    expect(formalLog).toContain('formal-ai considered the output');
    const qwen = summary.results.find((r) => r.target === 'qwen');
    const qwenLog = fs.readFileSync(qwen.logPath, 'utf8');
    // Qwen's reasoning_content thinking is captured, never lost.
    expect(qwenLog).toContain('Round thinking: qwen thought about the note');
    expect(qwenLog).toContain('qwen thought about the note');
    // The handoff system message is written once at the top of the log,
    // before the prompt section.
    expect(qwenLog).toContain('=== System message ===');
    expect(qwenLog).toContain('Trace of previous target formal-ai');
    expect(qwenLog.indexOf('=== System message ===')).toBeLessThan(
      qwenLog.indexOf('=== Prompts ===')
    );
    expect(qwenLog.indexOf('=== System message ===')).toBeLessThan(
      qwenLog.indexOf('Agentic execution transcript')
    );
    fs.rmSync(tmp, { recursive: true, force: true });
    fs.rmSync(logDir, { recursive: true, force: true });
  });

  it('records no thinking section when the model returns no reasoning', async () => {
    const logDir = tempDir();
    globalThis.fetch = async () =>
      new Response(
        JSON.stringify({
          choices: [
            {
              message: { role: 'assistant', content: 'plain answer' },
              finish_reason: 'stop',
            },
          ],
        }),
        { status: 200, headers: { 'content-type': 'application/json' } }
      );
    const summary = await runNaturalLanguageMode({
      request: 'answer plainly',
      config: {
        enabled: true,
        targets: ['qwen'],
        agentTargets: ['qwen'],
        logDir,
        qwenBaseUrl: 'http://qwen.test/v1',
        timeoutMs: 5000,
      },
    });
    const log = fs.readFileSync(summary.results[0].logPath, 'utf8');
    expect(log).toContain('=== Final speech ===');
    expect(log).toContain('plain answer');
    expect(log).not.toContain('Round thinking:');
    expect(log).not.toContain('=== Thinking ===');
    fs.rmSync(logDir, { recursive: true, force: true });
  });
});

describe('natural-language-mode thinking_steps capture', () => {
  const realFetch = globalThis.fetch;
  afterEach(() => {
    globalThis.fetch = realFetch;
  });

  it('renders thinking_steps entries as step: detail thinking text', () => {
    expect(
      reasoningTextOf({
        thinking_steps: [
          { step: 'dispatch_handler', detail: 'list_files' },
          { step: 'dispatch_handler', detail: 'unknown' },
        ],
      })
    ).toBe('dispatch_handler: list_files\ndispatch_handler: unknown');
  });

  it('records the Formal AI thinking_steps in the per-target log', async () => {
    const logDir = tempDir();
    globalThis.fetch = async () =>
      new Response(
        JSON.stringify({
          choices: [
            {
              message: {
                role: 'assistant',
                content: 'listed the files',
                thinking_steps: [
                  { step: 'dispatch_handler', detail: 'list_files' },
                ],
              },
              finish_reason: 'stop',
            },
          ],
        }),
        { status: 200, headers: { 'content-type': 'application/json' } }
      );
    const summary = await runNaturalLanguageMode({
      request: 'list the files',
      config: {
        enabled: true,
        targets: ['formal-ai'],
        agentTargets: ['formal-ai'],
        logDir,
        formalAiBaseUrl: 'http://formal-ai.test/v1',
        timeoutMs: 5000,
      },
    });
    const log = fs.readFileSync(summary.results[0].logPath, 'utf8');
    // The structured Formal AI thinking is captured as thinking text.
    expect(log).toContain('Round thinking: dispatch_handler: list_files');
    fs.rmSync(logDir, { recursive: true, force: true });
  });
});
