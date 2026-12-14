/**
 * Summarization output tests for natural-language mode: the final summary is
 * plain text by default (no markdown formatting, no timeline spine prefix),
 * configurable via summaryFormat / summarySpine; the configured summarizing
 * system prompts ride to each summarizing agent; the executing system prompt
 * rides to executing agents; and the run record captures the task prompt and
 * both summarization prompts.
 */

import { describe, it, expect, afterEach } from 'bun:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import {
  renderSummaryLines,
  runNaturalLanguageMode,
} from '../src/lib/natural-language-mode.js';

function tempDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'nl-summary-'));
}

function cleanup(dir) {
  fs.rmSync(dir, { recursive: true, force: true });
}

// Shared config for the two-target integration scenarios: both agent targets
// configured, logs in the given folder, bounded request timeouts.
const agentConfig = (logDir, targets = ['formal-ai', 'qwen']) => ({
  enabled: true,
  targets,
  agentTargets: targets,
  logDir,
  formalAiBaseUrl: 'http://formal-ai.test/v1',
  qwenBaseUrl: 'http://qwen.test/v1',
  timeoutMs: 5000,
});

const jsonResponse = (body) =>
  new Response(JSON.stringify(body), {
    status: 200,
    headers: { 'content-type': 'application/json' },
  });

// A stop-round chat response: the assistant's final answer, no tool calls.
const stopResponse = (content) =>
  jsonResponse({
    choices: [
      { message: { role: 'assistant', content }, finish_reason: 'stop' },
    ],
  });

describe('natural-language-mode summarization output', () => {
  const realFetch = globalThis.fetch;

  afterEach(() => {
    globalThis.fetch = realFetch;
  });

  // Stub fetch that answers each target per call: agent rounds first, then
  // the summarization request for that target. Records every request body.
  const stubRun = (formalReplies, qwenReplies) => {
    const payloads = [];
    const calls = { 'formal-ai': 0, qwen: 0 };
    globalThis.fetch = async (_url, init) => {
      const payload = JSON.parse(init.body);
      payloads.push(payload);
      const target = payload.model;
      const replies = target === 'formal-ai' ? formalReplies : qwenReplies;
      calls[target] += 1;
      const reply = replies[Math.min(calls[target] - 1, replies.length - 1)];
      return stopResponse(reply);
    };
    return { payloads, calls };
  };

  it('prints the final summary as plain text with no spine prefix', async () => {
    const tmp = tempDir();
    const logDir = tempDir();
    const { payloads } = stubRun(
      ['formal output', '**Formal summary**'],
      ['qwen output', '# Final summary\n- **done** everything']
    );
    const notes = [];
    const summary = await runNaturalLanguageMode({
      request: 'summarize task',
      config: { ...agentConfig(logDir), summarize: true },
      cwd: tmp,
      note: (m) => notes.push(m),
    });
    // Plain text by default: markdown formatting is stripped and the
    // `│ ` timeline spine prefix is gone, so each summary line is two
    // symbols shorter than the spine-prefixed rendering.
    expect(notes).toContain('Final summary');
    expect(notes).toContain('done everything');
    expect(notes).not.toContain('│ Final summary');
    expect(notes).not.toContain('# Final summary');
    expect(notes).not.toContain('**');
    expect('│ Final summary'.length).toBe('Final summary'.length + 2);
    // Both targets settled with speech and no tool calls, so the authority
    // verdict is failed (no tool calls) — the summary output is unaffected.
    expect(summary.authority).toBe('qwen');
    expect(summary.succeeded).toBe(false);
    cleanup(tmp);
    cleanup(logDir);
  });

  it('keeps markdown formatting and the spine when configured', async () => {
    const tmp = tempDir();
    const logDir = tempDir();
    stubRun(
      ['formal output', 'formal summary'],
      ['qwen output', '# Final summary\n- **done** everything']
    );
    const notes = [];
    await runNaturalLanguageMode({
      request: 'summarize task',
      config: {
        ...agentConfig(logDir),
        summarize: true,
        summaryFormat: 'markdown',
        summarySpine: true,
      },
      cwd: tmp,
      note: (m) => notes.push(m),
    });
    expect(notes).toContain('│ # Final summary');
    expect(notes).toContain('│ - **done** everything');
    cleanup(tmp);
    cleanup(logDir);
  });

  it('sends the configured summarizing system prompt to each summarizing agent', async () => {
    const tmp = tempDir();
    const logDir = tempDir();
    const { payloads } = stubRun(
      ['formal output', 'formal summary'],
      ['qwen output', 'final summary']
    );
    await runNaturalLanguageMode({
      request: 'summarize task',
      config: {
        ...agentConfig(logDir),
        summarize: true,
        agentSystemPrompts: {
          formalAi: { executing: '', summarizing: 'SUM-F' },
          qwen: { executing: '', summarizing: 'SUM-Q' },
        },
      },
      cwd: tmp,
    });
    const formalRequests = payloads.filter((p) => p.model === 'formal-ai');
    const qwenRequests = payloads.filter((p) => p.model === 'qwen');
    // The last request per target is its summarization request.
    const formalSummary = formalRequests.at(-1);
    const qwenSummary = qwenRequests.at(-1);
    expect(formalSummary.messages[0]).toEqual({
      role: 'system',
      content: 'SUM-F',
    });
    expect(formalSummary.messages.at(-1).role).toBe('user');
    expect(formalSummary.messages.at(-1).content).toContain('Run record:');
    expect(qwenSummary.messages[0]).toEqual({
      role: 'system',
      content: 'SUM-Q',
    });
    expect(qwenSummary.messages.at(-1).role).toBe('user');
    expect(qwenSummary.messages.at(-1).content).toContain(
      'Task: summarize task'
    );
    cleanup(tmp);
    cleanup(logDir);
  });

  it('sends no system message when no prompt is configured', async () => {
    const tmp = tempDir();
    const logDir = tempDir();
    const { payloads } = stubRun(
      ['formal output', 'formal summary'],
      ['qwen output', 'final summary']
    );
    await runNaturalLanguageMode({
      request: 'summarize task',
      config: { ...agentConfig(logDir), summarize: true },
      cwd: tmp,
    });
    for (const payload of payloads) {
      expect(payload.messages.some((m) => m.role === 'system')).toBe(false);
    }
    cleanup(tmp);
    cleanup(logDir);
  });

  it('sends the configured executing system prompt to executing agents', async () => {
    const tmp = tempDir();
    const logDir = tempDir();
    const { payloads } = stubRun(['exec done', 'ignored'], ['ignored']);
    await runNaturalLanguageMode({
      request: 'do the task',
      config: {
        ...agentConfig(logDir, ['formal-ai']),
        formalAiBaseUrl: 'http://example.test/v1',
        agentSystemPrompts: {
          formalAi: { executing: 'EXEC-F', summarizing: '' },
        },
      },
      cwd: tmp,
    });
    expect(payloads[0].messages[0]).toEqual({
      role: 'system',
      content: 'EXEC-F',
    });
    expect(payloads[0].messages[1]).toEqual({
      role: 'user',
      content: 'do the task',
    });
    cleanup(tmp);
    cleanup(logDir);
  });

  it('captures the task prompt and the summarization prompts in the run record', async () => {
    const tmp = tempDir();
    const logDir = tempDir();
    const { payloads } = stubRun(
      ['formal output', 'formal summary'],
      ['qwen output', 'final summary']
    );
    const summary = await runNaturalLanguageMode({
      request: 'summarize task',
      config: {
        ...agentConfig(logDir),
        summarize: true,
        agentSystemPrompts: {
          formalAi: { executing: '', summarizing: 'SUM-F' },
          qwen: { executing: '', summarizing: 'SUM-Q' },
        },
      },
      cwd: tmp,
    });
    const files = fs.readdirSync(summary.taskDir);
    const recordFile = files.find((name) => name.endsWith('.run-record.txt'));
    expect(recordFile).toBeDefined();
    const record = fs.readFileSync(
      path.join(summary.taskDir, recordFile),
      'utf8'
    );
    expect(record).toContain('task prompt:');
    expect(record).toContain('summarize task');
    expect(record).toContain('summarization prompt sent to formal-ai:');
    expect(record).toContain('summarization prompt sent to qwen:');
    expect(record).toContain('formal-ai summarizing system prompt:');
    expect(record).toContain('SUM-F');
    expect(record).toContain('qwen summarizing system prompt:');
    expect(record).toContain('SUM-Q');
    // The captured summarization prompts are the ones actually sent.
    const qwenSent = payloads.filter((p) => p.model === 'qwen').at(-1);
    expect(record).toContain(qwenSent.messages.at(-1).content);
    cleanup(tmp);
    cleanup(logDir);
  });

  it('renders plain summary lines by stripping markdown and adding no prefix', () => {
    expect(renderSummaryLines('# Title\n- **bold** item', {})).toEqual([
      'Title',
      'bold item',
    ]);
    expect(
      renderSummaryLines('# Title\n- **bold** item', { summarySpine: true })
    ).toEqual(['│ Title', '│ bold item']);
    expect(
      renderSummaryLines('# Title', { summaryFormat: 'markdown' })
    ).toEqual(['# Title']);
  });
});
