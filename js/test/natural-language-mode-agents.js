// Agent-target integration scenarios for natural-language mode: the full
// loop across configured targets, authority verdicts and transcript logs.
// Shared helpers live in ./natural-language-mode-helpers.js; the unit-level
// scenarios stay in natural-language-mode.js.
import { describe, it, expect, afterEach } from 'bun:test';
import fs from 'node:fs';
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

// A fake start-agent CLI on the stdin protocol: each invocation appends its
// stdin payload to the capture file and answers with a settled stop round, so
// the dispatch loop's per-pattern models and messages are observable.
function writeFakeCommander(dir, name = 'start-agent') {
  const impl = path.join(dir, `${name}.mjs`);
  fs.writeFileSync(
    impl,
    [
      "import fs from 'node:fs';",
      'const payload = fs.readFileSync(0, "utf8");',
      'if (process.env.NL_CAPTURE)',
      '  fs.appendFileSync(process.env.NL_CAPTURE, payload + "\\n");',
      "console.log(JSON.stringify({choices:[{message:{content:'done'}}]}));",
    ].join('\n'),
    'utf8'
  );
  const bin = path.join(
    dir,
    process.platform === 'win32' ? `${name}.cmd` : name
  );
  fs.writeFileSync(
    bin,
    process.platform === 'win32'
      ? `@echo off\r\n"${process.execPath}" "${impl}" %*\r\n`
      : `#!/bin/sh\nexec "${process.execPath}" "${impl}" "$@"\n`,
    { mode: 0o755 }
  );
  return bin;
}

// A fake pi model definitions file for the START_NL_PI_MODELS override: each
// provider declares one model with the given context window and output reserve.
function writePiModels(dir, providers) {
  const file = path.join(dir, 'pi-models.json');
  fs.writeFileSync(
    file,
    JSON.stringify({
      providers: Object.fromEntries(
        Object.entries(providers).map(
          ([name, { contextWindow, maxTokens }]) => [
            name,
            { models: [{ contextWindow, maxTokens }] },
          ]
        )
      ),
    }),
    'utf8'
  );
  return file;
}

describe('natural-language-mode agent target integration', () => {
  const realFetch = globalThis.fetch;
  const realPiModels = process.env.START_NL_PI_MODELS;
  const realCapture = process.env.NL_CAPTURE;

  afterEach(() => {
    globalThis.fetch = realFetch;
    if (realPiModels === undefined) {
      delete process.env.START_NL_PI_MODELS;
    } else {
      process.env.START_NL_PI_MODELS = realPiModels;
    }
    if (realCapture === undefined) {
      delete process.env.NL_CAPTURE;
    } else {
      process.env.NL_CAPTURE = realCapture;
    }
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

  it('dispatches every declared pi pattern separately with its own run, log and trace', async () => {
    const tmp = tempDir();
    const logDir = tempDir();
    const capture = path.join(tmp, 'capture.jsonl');
    const bin = writeFakeCommander(tmp);
    process.env.NL_CAPTURE = capture;
    process.env.START_NL_PI_MODELS = writePiModels(tmp, {
      alpha: { contextWindow: 200000, maxTokens: 2000 },
      beta: { contextWindow: 200000, maxTokens: 2000 },
    });
    const config = {
      ...agentConfig(logDir, ['pi']),
      handoffTrace: true,
      agentCommander: { available: true, bin },
      agentModels: { pi: ['alpha/model-a:high', 'beta/model-b:high'] },
    };
    const notes = [];
    const summary = await runNaturalLanguageMode({
      request: 'do the thing',
      config,
      cwd: tmp,
      note: (m) => notes.push(m),
    });
    // Every declared pattern dispatches once, in declaration order.
    expect(summary.results).toHaveLength(2);
    expect(summary.results.map((r) => r.model)).toEqual([
      'alpha/model-a:high',
      'beta/model-b:high',
    ]);
    expect(summary.results.every((r) => r.target === 'pi' && r.ok)).toBe(true);
    // Each dispatch ran through the commander with its own model pattern.
    const payloads = fs
      .readFileSync(capture, 'utf8')
      .trim()
      .split('\n')
      .map((line) => JSON.parse(line));
    expect(payloads).toHaveLength(2);
    expect(payloads.map((p) => p.model)).toEqual([
      'alpha/model-a:high',
      'beta/model-b:high',
    ]);
    // The first dispatch carries no trace; the second receives the first's
    // trace handoff as a system message before the task message.
    expect(payloads[0].messages[0]).toEqual({
      role: 'user',
      content: 'do the thing',
    });
    expect(payloads[1].messages[0].role).toBe('system');
    expect(payloads[1].messages[0].content).toContain('Final answer: done');
    expect(payloads[1].messages.at(-1)).toEqual({
      role: 'user',
      content: 'do the thing',
    });
    // Each dispatch gets its own numbered log; the recordings never collide.
    const [first, second] = summary.results;
    expect(first.logPath).not.toBe(second.logPath);
    expect(path.basename(first.logPath)).toMatch(/-1\.log$/);
    expect(path.basename(second.logPath)).toMatch(/-2\.log$/);
    expect(fs.readFileSync(first.logPath, 'utf8')).toContain(
      'Agentic execution transcript'
    );
    expect(fs.readFileSync(second.logPath, 'utf8')).toContain(
      'Agentic execution transcript'
    );
    // Two session blocks: exactly one handoff separator between them.
    expect(notes.filter((line) => line.startsWith('├'))).toHaveLength(1);
    cleanup(tmp);
    cleanup(logDir);
  });

  it('accumulates every numbered pi pattern log into the dataset folder', async () => {
    const tmp = tempDir();
    const logDir = tempDir();
    const datasetDir = tempDir();
    const bin = writeFakeCommander(tmp);
    process.env.START_NL_PI_MODELS = writePiModels(tmp, {
      alpha: { contextWindow: 200000, maxTokens: 2000 },
      beta: { contextWindow: 200000, maxTokens: 2000 },
    });
    const config = {
      ...agentConfig(logDir, ['pi']),
      agentCommander: { available: true, bin },
      agentModels: { pi: ['alpha/model-a:high', 'beta/model-b:high'] },
      prDir: datasetDir,
    };
    const summary = await runNaturalLanguageMode({
      request: 'do the thing',
      config,
      cwd: tmp,
    });
    expect(summary.failures).toBe(0);
    expect(summary.results).toHaveLength(2);
    // The dataset task folder carries the pi folder with one numbered log per
    // dispatched pattern — the multi-pattern target is no longer skipped by
    // the accumulation, whose folder entry was the missing pi folder.
    expect(summary.datasetTaskDir).not.toBeNull();
    const piDatasetDir = path.join(summary.datasetTaskDir, 'pi');
    expect(fs.lstatSync(piDatasetDir).isDirectory()).toBe(true);
    const names = fs.readdirSync(piDatasetDir).sort();
    expect(names).toHaveLength(2);
    expect(names[0]).toMatch(/-1\.log$/);
    expect(names[1]).toMatch(/-2\.log$/);
    // Each dataset entry is byte-identical to its local recording: the full
    // transcript and the raw response body appendix are preserved.
    for (const [index, name] of names.entries()) {
      const datasetLog = fs.readFileSync(path.join(piDatasetDir, name), 'utf8');
      expect(datasetLog).toContain('Agentic execution transcript');
      expect(datasetLog).toContain('Raw response bodies (appendix)');
      expect(datasetLog).toBe(
        fs.readFileSync(summary.results[index].logPath, 'utf8')
      );
    }
    cleanup(tmp);
    cleanup(logDir);
    cleanup(datasetDir);
  });

  it('resolves the context budget per dispatched pattern', async () => {
    const tmp = tempDir();
    const logDir = tempDir();
    const capture = path.join(tmp, 'capture.jsonl');
    const bin = writeFakeCommander(tmp);
    process.env.NL_CAPTURE = capture;
    // The tiny provider (window 20, output reserve 15) leaves a ceiling of 5
    // characters; the big provider (window 100000) leaves a generous one.
    process.env.START_NL_PI_MODELS = writePiModels(tmp, {
      tiny: { contextWindow: 20, maxTokens: 15 },
      big: { contextWindow: 100000, maxTokens: 1000 },
    });
    const config = {
      ...agentConfig(logDir, ['pi']),
      agentCommander: { available: true, bin },
      agentModels: { pi: ['tiny/small:high', 'big/large:high'] },
    };
    const summary = await runNaturalLanguageMode({
      request: 'do the thing',
      config,
      cwd: tmp,
    });
    // The tiny pattern's ceiling rejects the request before any dispatch...
    expect(summary.results).toHaveLength(2);
    expect(summary.results[0].model).toBe('tiny/small:high');
    expect(summary.results[0].ok).toBe(false);
    expect(summary.results[0].error).toBe(
      'required messages exceed the context budget'
    );
    expect(summary.results[0].stopReason).toBe('context-budget');
    // ...while the big pattern's ceiling admits it and the run settles.
    expect(summary.results[1].model).toBe('big/large:high');
    expect(summary.results[1].ok).toBe(true);
    expect(summary.results[1].settled).toBe(true);
    // Only the admitted pattern reached the commander.
    const payloads = fs
      .readFileSync(capture, 'utf8')
      .trim()
      .split('\n')
      .map((line) => JSON.parse(line));
    expect(payloads).toHaveLength(1);
    expect(payloads[0].model).toBe('big/large:high');
    cleanup(tmp);
    cleanup(logDir);
  });
});
