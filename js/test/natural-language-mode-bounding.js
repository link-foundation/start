import {
  describe,
  it,
  expect,
  afterEach,
  afterAll,
  beforeEach,
} from 'bun:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import {
  runNaturalLanguageMode,
  runAgentTarget,
} from '../src/lib/natural-language-mode.js';

function tempDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'nl-bounding-'));
}

function cleanup(dir) {
  fs.rmSync(dir, { recursive: true, force: true });
}

// Hermetic guard: this file stubs globalThis.fetch for every agent round, but
// resolveAgentCommander() would otherwise find a real commander on the host
// (the bun wrapper at ~/.config/start-command/start-agent-bun) and dispatch
// through live agents instead of the stub — rounds then time out and stray
// agent processes accumulate. Pointing the configured bin at a missing path
// makes resolveAgentCommander report unavailable, so every round falls back
// to direct HTTP through the test's fetch stub.
const originalCommanderEnv = process.env.START_NL_AGENT_COMMANDER;
beforeEach(() => {
  process.env.START_NL_AGENT_COMMANDER = path.join(
    os.tmpdir(),
    'absent-agent-commander-bin'
  );
});
afterAll(() => {
  if (originalCommanderEnv === undefined) {
    delete process.env.START_NL_AGENT_COMMANDER;
  } else {
    process.env.START_NL_AGENT_COMMANDER = originalCommanderEnv;
  }
});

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

// A single-tool-call chat response: one assistant message planning one call.
const toolCallResponse = (id, name, args, content = '') =>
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
const stopResponse = (content) =>
  jsonResponse({
    choices: [
      { message: { role: 'assistant', content }, finish_reason: 'stop' },
    ],
  });

describe('natural-language-mode request-context bounding', () => {
  const realFetch = globalThis.fetch;

  afterEach(() => {
    globalThis.fetch = realFetch;
  });

  // One distinctly-marked file per round: the markers are long enough that a
  // compacted or dropped tool result cannot carry them.
  function seedFiles(tmp, markers) {
    for (const marker of markers) {
      fs.writeFileSync(
        path.join(tmp, `${marker}.txt`),
        marker.repeat(200),
        'utf8'
      );
    }
  }

  // Stub fetch: one read_file round per marker, then the final answer, plus the
  // record of every posted request body.
  function roundStub(markers) {
    const payloads = [];
    let calls = 0;
    const stub = async (_url, init) => {
      payloads.push(JSON.parse(init.body));
      calls += 1;
      return calls <= markers.length
        ? toolCallResponse(`c${calls}`, 'read_file', {
            path: `${markers[calls - 1]}.txt`,
          })
        : stopResponse('read every file');
    };
    return { stub, payloads };
  }

  // Every tool result must still pair with the assistant tool call that asked
  // for it, or the endpoint rejects the request.
  function expectPaired(messages) {
    for (const message of messages) {
      if (message.role !== 'tool') {
        continue;
      }
      const asker = messages.find(
        (entry) =>
          entry.role === 'assistant' &&
          Array.isArray(entry.tool_calls) &&
          entry.tool_calls.some((call) => call.id === message.tool_call_id)
      );
      expect(asker).toBeDefined();
    }
  }

  it('bounds every round the agent loop sends', async () => {
    const tmp = tempDir();
    const markers = ['alpha', 'bravo', 'charlie', 'delta', 'echo'];
    seedFiles(tmp, markers);
    const { stub } = roundStub(markers);
    globalThis.fetch = stub;
    const agent = await runAgentTarget(
      'http://example.test/v1',
      'formal-ai',
      'read every file',
      { cwd: tmp, timeoutMs: 5000, contextBudget: 2000 }
    );
    expect(agent.rounds).toHaveLength(6);
    for (const payload of agent.rounds.map((round) => round.request.messages)) {
      expectPaired(payload);
    }
    const last = agent.rounds.at(-1).request.messages;
    const text = JSON.stringify(last);
    // The task prompt is never dropped, the newest result rides whole, and the
    // oldest result is compacted or dropped.
    expect(text).toContain('read every file');
    expect(text).toContain('echo'.repeat(20));
    expect(text).not.toContain('alpha'.repeat(20));
    // The round record logs exactly what was sent, bounded.
    expect(text).not.toContain('bravo'.repeat(20));
    cleanup(tmp);
  });

  it('passes the configured budget to every agent round', async () => {
    const tmp = tempDir();
    const logDir = tempDir();
    const markers = ['one', 'two', 'three', 'four', 'five'];
    seedFiles(tmp, markers);
    const { stub, payloads } = roundStub(markers);
    globalThis.fetch = stub;
    const summary = await runNaturalLanguageMode({
      request: 'read every file',
      config: {
        ...agentConfig(logDir, ['formal-ai']),
        formalAiBaseUrl: 'http://example.test/v1',
        // The configured budget bounds every round of this session.
        agentContextBudget: 2000,
      },
      cwd: tmp,
    });
    expect(summary.succeeded).toBe(true);
    expect(payloads).toHaveLength(6);
    const last = payloads.at(-1);
    const text = JSON.stringify(last.messages);
    expect(text).toContain('read every file');
    expect(text).toContain('five'.repeat(20));
    expect(text).not.toContain('one'.repeat(20));
    expectPaired(last.messages);
    cleanup(tmp);
    cleanup(logDir);
  });
});
