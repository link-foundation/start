// Agent-target integration scenarios for natural-language mode: the full
// loop across configured targets, authority verdicts and transcript logs.
// Shared helpers live in ./natural-language-mode-helpers.js; the unit-level
// scenarios stay in natural-language-mode.js.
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

import { runNaturalLanguageMode } from '../src/lib/natural-language-mode.js';
import {
  agentConfig,
  cleanup,
  plainConfig,
  stopResponse,
  tempDir,
  toolCallResponse,
} from './natural-language-mode-helpers.js';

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

describe('natural-language-mode agent target integration', () => {
  const realFetch = globalThis.fetch;

  afterEach(() => {
    globalThis.fetch = realFetch;
  });

  // A single-tool-call round: the shared helper with empty assistant content.
  const toolCallRound = (id, name, args) => toolCallResponse(id, name, args);
  const stopRound = (content) => stopResponse(content);
  // Fetch stub routing by target model: agent targets answer with a scripted
  // round list indexed by request count.
  const stubTargets = (formalRounds, qwenRounds) => {
    let formalCalls = 0;
    let qwenCalls = 0;
    return async (_url, init) => {
      const payload = JSON.parse(init.body);
      const isFormal = payload.model === 'formal-ai';
      const round = isFormal
        ? (formalRounds[formalCalls++] ?? formalRounds.at(-1))
        : (qwenRounds[qwenCalls++] ?? qwenRounds.at(-1));
      return typeof round === 'string' ? stopRound(round) : round;
    };
  };

  it('runs agent targets through the loop and logs the transcript', async () => {
    const tmp = tempDir();
    const logDir = tempDir();
    const firstRound = toolCallResponse(
      'c1',
      'write_file',
      { path: 'note.txt', content: 'ran' },
      'working on it'
    );
    globalThis.fetch = async (url, init) =>
      JSON.parse(init.body).messages.length === 1
        ? firstRound
        : stopRound('wrote note.txt');
    const config = {
      ...agentConfig(logDir, ['formal-ai']),
      formalAiBaseUrl: 'http://example.test/v1',
    };
    const notes = [];
    const summary = await runNaturalLanguageMode({
      request: 'write note.txt',
      config,
      cwd: tmp,
      note: (m) => notes.push(m),
    });
    // Speech sits inside the spine: bar-prefixed, never plain (new spec,
    // part 1) — applied to both agent targets.
    expect(notes).toContain('│ working on it');
    expect(summary.failures).toBe(0);
    expect(summary.results).toHaveLength(1);
    expect(summary.results[0].executed).toHaveLength(1);
    expect(summary.results[0].executed[0].ok).toBe(true);
    expect(fs.readFileSync(path.join(tmp, 'note.txt'), 'utf8')).toBe('ran');
    const log = fs.readFileSync(summary.results[0].logPath, 'utf8');
    expect(log).toContain('Agentic execution transcript');
    expect(log).toContain('write_file');
    cleanup(tmp);
    cleanup(logDir);
  });

  it('the final agent authority decides success when an earlier target failed a tool call', async () => {
    const tmp = tempDir();
    const logDir = tempDir();
    // Formal AI fails a read (dataset backlog); Qwen (the corrector) writes
    // the file successfully, so the command succeeds.
    globalThis.fetch = stubTargets(
      [
        toolCallRound('f1', 'read_file', { path: 'absent.txt' }),
        'formal-ai could not read absent.txt',
      ],
      [
        toolCallRound('q1', 'write_file', { path: 'note.txt', content: 'ran' }),
        'wrote note.txt',
      ]
    );
    const summary = await runNaturalLanguageMode({
      request: 'write note.txt',
      config: agentConfig(logDir),
      cwd: tmp,
    });
    expect(summary.authority).toBe('qwen');
    expect(summary.succeeded).toBe(true);
    const formalAi = summary.results.find((r) => r.target === 'formal-ai');
    expect(formalAi.executed.some((entry) => !entry.ok)).toBe(true);
    const qwen = summary.results.find((r) => r.target === 'qwen');
    expect(qwen.executed.every((entry) => entry.ok)).toBe(true);
    expect(fs.readFileSync(path.join(tmp, 'note.txt'), 'utf8')).toBe('ran');
    cleanup(tmp);
    cleanup(logDir);
  });

  it('a settled authority that recovers from exploratory failures succeeds', async () => {
    const tmp = tempDir();
    const logDir = tempDir();
    // Qwen fails an exploratory read, retries with a successful write, then
    // settles: the command succeeds on the authority's sound work.
    globalThis.fetch = stubTargets(
      [
        toolCallRound('f1', 'read_file', { path: 'absent.txt' }),
        'formal-ai could not read absent.txt',
      ],
      [
        toolCallRound('q1', 'read_file', { path: 'absent.txt' }),
        toolCallRound('q2', 'write_file', { path: 'note.txt', content: 'ran' }),
        'wrote note.txt',
      ]
    );
    const summary = await runNaturalLanguageMode({
      request: 'write note.txt',
      config: agentConfig(logDir),
      cwd: tmp,
    });
    expect(summary.authority).toBe('qwen');
    expect(summary.succeeded).toBe(true);
    const qwen = summary.results.find((r) => r.target === 'qwen');
    expect(qwen.settled).toBe(true);
    expect(qwen.executed.some((entry) => !entry.ok)).toBe(true);
    expect(qwen.executed.some((entry) => entry.ok)).toBe(true);
    expect(fs.readFileSync(path.join(tmp, 'note.txt'), 'utf8')).toBe('ran');
    cleanup(tmp);
    cleanup(logDir);
  });

  it('the final agent authority failing fails the command', async () => {
    const tmp = tempDir();
    const logDir = tempDir();
    // Formal AI writes the file, but Qwen (the corrector) fails a read, so
    // the command fails even though earlier work succeeded.
    globalThis.fetch = stubTargets(
      [
        toolCallRound('f1', 'write_file', { path: 'note.txt', content: 'ran' }),
        'wrote note.txt',
      ],
      [
        toolCallRound('q1', 'read_file', { path: 'absent.txt' }),
        'qwen could not read absent.txt',
      ]
    );
    const summary = await runNaturalLanguageMode({
      request: 'write note.txt',
      config: agentConfig(logDir),
      cwd: tmp,
    });
    expect(summary.authority).toBe('qwen');
    expect(summary.succeeded).toBe(false);
    cleanup(tmp);
    cleanup(logDir);
  });

  it('a failed-only session renders failed, never a false success', async () => {
    const tmp = tempDir();
    const logDir = tempDir();
    // Round 1: the agent runs a fabricated command that fails with exit 127;
    // round 2 settles with no speech. No real work happened, so the verdict
    // reflects the failure with the work note and keeps the round detail.
    globalThis.fetch = async (_url, init) =>
      JSON.parse(init.body).messages.length === 1
        ? toolCallResponse('c1', 'run_shell_command', {
            command: 'nl-fabricated-command',
          })
        : stopResponse('');
    const notes = [];
    const summary = await runNaturalLanguageMode({
      request: 'ship it',
      config: {
        ...agentConfig(logDir, ['formal-ai']),
        formalAiBaseUrl: 'http://example.test/v1',
      },
      cwd: tmp,
      note: (m) => notes.push(m),
    });
    expect(summary.succeeded).toBe(false);
    expect(notes).toContain(
      '│ error     failed — all 1 tool call(s) failed, settled after 2 round(s)'
    );
    expect(notes).toContain('│ verdict   failed');
    expect(notes).toContain('│ authority formal-ai (failed)');
    cleanup(tmp);
    cleanup(logDir);
  });

  it('a session that settles with no work renders no progress', async () => {
    const logDir = tempDir();
    globalThis.fetch = async () => stopResponse('');
    const notes = [];
    const summary = await runNaturalLanguageMode({
      request: 'say nothing useful',
      config: {
        ...agentConfig(logDir, ['formal-ai']),
        formalAiBaseUrl: 'http://example.test/v1',
      },
      note: (m) => notes.push(m),
    });
    expect(summary.succeeded).toBe(false);
    expect(notes).toContain(
      '│ verdict   no progress — settled after 1 round(s)'
    );
    expect(notes).toContain('│ verdict   failed');
    expect(notes).toContain('│ authority formal-ai (no progress)');
    cleanup(logDir);
  });

  it('falls back to the established contract when no agent target ran', async () => {
    const logDir = tempDir();
    // No agent target ran (endpoints unconfigured): there is no corrector
    // verdict, so the established contract holds — target-level errors are
    // logged receipts and the command still succeeds.
    const config = {
      ...plainConfig(logDir),
      targets: ['formal-ai', 'qwen'],
      agentTargets: [],
      timeoutMs: 5000,
    };
    const summary = await runNaturalLanguageMode({
      request: 'list me files',
      config,
    });
    expect(summary.authority).toBeNull();
    expect(summary.succeeded).toBe(true);
    expect(summary.results).toHaveLength(2);
    cleanup(logDir);
  });

  it('counts unreachable agent targets as failures', async () => {
    const logDir = tempDir();
    globalThis.fetch = async () => {
      throw new Error('refused');
    };
    const config = {
      ...agentConfig(logDir, ['formal-ai']),
      formalAiBaseUrl: 'http://example.test/v1',
    };
    const summary = await runNaturalLanguageMode({ request: 'task', config });
    expect(summary.failures).toBe(0);
    expect(summary.results).toHaveLength(1);
    expect(summary.results[0].ok).toBe(false);
    cleanup(logDir);
  });
});
