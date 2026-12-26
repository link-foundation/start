import { expect, test } from 'bun:test';
import fs from 'node:fs';
import path from 'node:path';
import {
  convertOutput,
  convertRuns,
} from '../../scripts/convert-natural-language-runs.mjs';
import {
  agentVerdict,
  createRenderers,
} from '../src/lib/natural-language-console.js';
import { runNaturalLanguageMode } from '../src/lib/natural-language-mode.js';
import {
  agentConfig,
  cleanup,
  stopResponse,
  tempDir,
  toolCallResponse,
} from './natural-language-mode-helpers.js';

const prompts = {
  git: 'Show git status',
  read: 'Read note.txt',
  write: 'Create note.txt',
  list: 'List files',
  other: 'Explain this project',
};
const fixtures = path.join(import.meta.dirname, 'fixtures/natural-language');
const files = fs
  .readdirSync(fixtures)
  .filter((file) => file.endsWith('.json'))
  .map((file) => path.join(fixtures, file));
if (process.env.START_REPLAY_FIXTURE) {
  files.push(process.env.START_REPLAY_FIXTURE);
}

// Replay only fixed responses, never commands, paths or text from recordings.
function mockRound(session, turn, task) {
  if (turn < session.calls.length) {
    if (session.calls[turn] && task === 'write') {
      return toolCallResponse(String(turn), 'write_file', {
        path: 'note.txt',
        content: 'hello',
      });
    }
    return toolCallResponse(String(turn), 'read_file', {
      path: session.calls[turn] ? 'note.txt' : 'absent.txt',
    });
  }
  if (session.response === 'timeout') {
    throw new Error('The operation timed out.');
  }
  if (session.response === 'refused') {
    throw new Error('ECONNREFUSED');
  }
  if (session.response === 'error') {
    throw new Error('offline failure');
  }
  return stopResponse(session.response === 'empty' ? '' : 'done');
}

async function replay({ task, sessions }, timelineStyle) {
  expect(Object.hasOwn(prompts, task)).toBe(true);
  expect(sessions.length).toBeGreaterThan(0);
  expect(sessions.length).toBeLessThanOrEqual(2);
  for (const session of sessions) {
    expect(['formal-ai', 'qwen']).toContain(session.target);
    expect(session.calls.length).toBeLessThanOrEqual(64);
  }
  if (sessions.some((s) => s.response === 'delegated')) {
    // Commander-internal tools are opaque. Exercise the actual verdict and
    // renderer boundary without invoking any binary.
    const renderer = createRenderers({ timelineStyle });
    for (const session of sessions) {
      const { calls, response, expected, target } = session;
      const okCalls = calls.filter(Boolean).length;
      const progress = {
        okCalls,
        failedCalls: calls.length - okCalls,
        speech: response === 'empty' ? '' : 'done',
        delegated: response === 'delegated',
      };
      const result = agentVerdict(
        ['answer', 'delegated', 'empty'].includes(response),
        progress,
        null
      );
      expect(result.verdict).toBe(expected);
      expect(
        renderer.footer(target, result.verdict, result.detail).join('\n')
      ).toContain(expected);
    }
    return;
  }
  const cwd = tempDir();
  const previous = globalThis.fetch;
  const turns = new Map();
  const notes = [];
  try {
    fs.writeFileSync(path.join(cwd, 'note.txt'), 'original');
    globalThis.fetch = async (_, init) => {
      const { model } = JSON.parse(init.body);
      const turn = turns.get(model) ?? 0;
      turns.set(model, turn + 1);
      return mockRound(
        sessions.find((s) => s.target === model),
        turn,
        task
      );
    };
    const targets = sessions.map((s) => s.target);
    const run = await runNaturalLanguageMode({
      request: prompts[task],
      cwd,
      config: {
        ...agentConfig(path.join(cwd, 'logs'), targets),
        timelineStyle,
        maxRounds: 65,
      },
      note: (line) => notes.push(line),
    });
    expect(run.authority).toBe(targets.at(-1));
    expect(run.succeeded).toBe(sessions.at(-1).expected === 'succeeded');
    for (const session of sessions) {
      expect(turns.get(session.target)).toBe(session.calls.length + 1);
    }
    const output = notes.join('\n');
    expect(convertOutput(output, prompts[task])).toEqual({ task, sessions });
    const saved = fs
      .readdirSync(run.taskDir)
      .find((name) => name.endsWith('.cli-output.log'));
    expect(
      fs.readFileSync(path.join(run.taskDir, saved), 'utf8').trimEnd()
    ).toBe(output.trimEnd());
    expect(convertRuns([run.taskDir])).toEqual([{ task, sessions, count: 1 }]);
    // Reproduce older non-summary runs where only target logs had content.
    fs.truncateSync(path.join(run.taskDir, saved));
    expect(convertRuns([run.taskDir])).toEqual([{ task, sessions, count: 1 }]);
  } finally {
    globalThis.fetch = previous;
    cleanup(cwd);
  }
}

for (const [index, file] of files.entries()) {
  const cases = JSON.parse(fs.readFileSync(file, 'utf8'));
  for (const [i, entry] of cases.entries()) {
    test(`offline recording ${index + 1}.${i + 1} (${entry.task}, ${entry.count} runs)`, async () => {
      await replay(entry, 'single');
      await replay(entry, 'nested');
    });
  }
}

test('groups repeats across tasks, skips symlinks and rejects missing evidence', () => {
  const dir = tempDir();
  try {
    fs.writeFileSync(path.join(dir, 'prompt.md'), '# Read sensitive.txt');
    const record =
      '### qwen\nstatus: ok\nfinal answer:\nsecret\nexecuted tool calls:\n- read_file [ok]\n';
    fs.writeFileSync(path.join(dir, 'one.run-record.txt'), record);
    fs.writeFileSync(path.join(dir, 'one.cli-output.log'), '');
    fs.writeFileSync(path.join(dir, 'two.run-record.txt'), record);
    if (process.platform !== 'win32') {
      fs.symlinkSync(dir, path.join(dir, 'loop'));
    }
    const cases = convertRuns([dir]);
    expect(cases).toEqual([
      {
        task: 'read',
        count: 2,
        sessions: [
          {
            target: 'qwen',
            calls: [true],
            response: 'answer',
            expected: 'succeeded',
          },
        ],
      },
    ]);
    expect(() => convertOutput('incomplete')).toThrow();
    expect(() =>
      convertOutput(
        '│ agent     formal-ai\n│ verdict   succeeded\n│ agent     qwen\n│ endpoint  https://example.invalid'
      )
    ).toThrow();
    fs.writeFileSync(path.join(dir, 'three.cli-output.log'), '');
    expect(() => convertRuns([dir])).toThrow();
  } finally {
    cleanup(dir);
  }
});
