/**
 * Console-rendering tests for natural-language mode (issue #284).
 *
 * Split out of test/natural-language-mode.js so both files stay under the
 * line cap enforced by check-file-size: the console renderers (single and
 * nested timeline styles, embedded JSON on and off, and the streamed session
 * narration) are asserted here, while the client's execution, storage and tool
 * behavior stay in the mode file.
 */

import { describe, it, expect, afterEach } from 'bun:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { runNaturalLanguageMode } from '../src/lib/natural-language-mode.js';
import { HANDOFF_SEPARATOR_WIDTH } from '../src/lib/output-blocks.js';
import {
  agentVerdict,
  createRenderers,
  handoffSeparatorLines,
  noOutputLine,
  roundFailureLines,
  sessionFooterLines,
  sessionHeaderLines,
  sessionSeparator,
  spineSpeechLines,
  summaryLines,
  toolCallLine,
  toolResultLines,
  flattenText,
} from '../src/lib/natural-language-console.js';

function tempDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'nl-console-'));
}

function cleanup(dir) {
  fs.rmSync(dir, { recursive: true, force: true });
}

// A fetch stub installed by a test must never outlive that test: when an
// assertion fails, the inline restore at the end of the test body is skipped
// and the dead mock leaks into the other test files — the body-less GET of
// the release-git tests then throws a JSON parse error on undefined. The real
// fetch is therefore remembered when the stub goes in (stubFetch) and restored
// unconditionally by afterEach (guardFetchStub), making the stub lifetime
// unconditional.
let realFetchForCurrentTest = null;

// Installs a fetch stub and remembers the real fetch for the afterEach restore.
function stubFetch(stub) {
  realFetchForCurrentTest = globalThis.fetch;
  globalThis.fetch = stub;
}

// Registers the unconditional fetch restore for the tests of a describe block.
function guardFetchStub() {
  afterEach(() => {
    if (realFetchForCurrentTest !== null) {
      globalThis.fetch = realFetchForCurrentTest;
      realFetchForCurrentTest = null;
    }
  });
}

// Hardened stub payload reader: a request without a body (such as the plain
// GET of the release-git tests) has no init.body, and JSON.parse(undefined)
// throws — a body-less request is treated as an empty chat request instead.
const stubPayload = (init) =>
  init && typeof init.body === 'string'
    ? JSON.parse(init.body)
    : { messages: [] };

const jsonResponse = (body) =>
  new Response(JSON.stringify(body), {
    status: 200,
    headers: { 'content-type': 'application/json' },
  });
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

const plainConfig = (logDir) => ({
  enabled: true,
  logDir,
  formalAiBaseUrl: null,
  qwenBaseUrl: null,
});

// Shared config for the streamed narration scenarios: both agent targets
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

// A stop-round chat response: the assistant's final answer, no tool calls.
const stopResponse = (content) =>
  jsonResponse({
    choices: [
      { message: { role: 'assistant', content }, finish_reason: 'stop' },
    ],
  });

describe('natural-language-console rendering', () => {
  const cases = [
    [
      'header with endpoint',
      sessionHeaderLines('qwen', 'http://qwen.test/v1'),
      ['│ agent     qwen', '│ endpoint  http://qwen.test/v1'],
    ],
    [
      'header with failure',
      sessionHeaderLines('qwen', 'endpoint not configured'),
      ['│ agent     qwen', '│ error     endpoint not configured'],
    ],
    [
      'footer succeeded',
      sessionFooterLines('qwen', true, 'settled after 1 round(s)'),
      [
        '✓',
        '│ agent     qwen',
        '│ verdict   succeeded — settled after 1 round(s)',
      ],
    ],
    [
      'footer failed',
      sessionFooterLines('qwen', false, 'endpoint not configured'),
      ['✗', '│ agent     qwen', '│ error     failed — endpoint not configured'],
    ],
    [
      'footer failed-only session with the work note',
      sessionFooterLines(
        'formal-ai',
        'failed',
        'all 1 tool call(s) failed, settled after 2 round(s)'
      ),
      [
        '✗',
        '│ agent     formal-ai',
        '│ error     failed — all 1 tool call(s) failed, settled after 2 round(s)',
      ],
    ],
    [
      'footer no progress',
      sessionFooterLines(
        'formal-ai',
        'no progress',
        'settled after 1 round(s)'
      ),
      [
        '✗',
        '│ agent     formal-ai',
        '│ verdict   no progress — settled after 1 round(s)',
      ],
    ],
    [
      'single-line result breaks the spine',
      toolResultLines('shell', JSON.stringify({ command: 'echo hi' }), {
        ok: true,
        output: 'first',
      }),
      ['$ echo hi', '', 'first', '', '✓', '│'],
    ],
    [
      'multi-line result blank-lined inside the block',
      toolResultLines('shell', JSON.stringify({ command: 'echo hi' }), {
        ok: true,
        output: 'first\nsecond',
      }),
      ['$ echo hi', '', 'first', 'second', '', '✓', '│'],
    ],
    [
      'failed result',
      toolResultLines('read', JSON.stringify({ path: 'absent.txt' }), {
        ok: false,
        output: 'ENOENT: absent.txt',
      }),
      ['$ read absent.txt', '', 'ENOENT: absent.txt', '', '✗', '│'],
    ],
    [
      'failed result exit code, receipt stripped',
      toolResultLines('shell', JSON.stringify({ command: 'exit 3' }), {
        ok: false,
        output: '{"exit_code":3}',
      }),
      ['$ exit 3', '', '✗ (exit 3)', '│'],
    ],
    [
      'empty success receipt stripped',
      toolResultLines('shell', JSON.stringify({ command: 'true' }), {
        ok: true,
        output: '{"exit_code":0}',
      }),
      ['$ true', '', '✓', '│'],
    ],
    [
      'embedded JSON keeps the raw receipt',
      toolResultLines(
        'shell',
        JSON.stringify({ command: 'exit 3' }),
        { ok: false, output: '{"exit_code":3}' },
        { embedJson: true }
      ),
      ['$ exit 3', '', '{"exit_code":3}', '', '✗ (exit 3)', '│'],
    ],
    [
      'failed round',
      roundFailureLines(1, 'connection refused'),
      ['✗', 'round 1 failed — connection refused', '│'],
    ],
    [
      'summary block',
      summaryLines({
        verdict: 'succeeded',
        total: 3,
        ok: 2,
        failed: 1,
        logged: 'formal-ai, qwen',
        authority: 'qwen (succeeded)',
        logDir: '/tmp/logs',
      }),
      [
        '│',
        '│ verdict   succeeded',
        '│ calls     3 (2 ok, 1 failed)',
        '│ logged    formal-ai, qwen',
        '│ authority qwen (succeeded)',
        '│ logs      /tmp/logs',
      ],
    ],
  ];
  for (const [name, actual, expected] of cases) {
    it(`renders ${name} as single-layer timeline lines`, () => {
      expect(actual).toEqual(expected);
    });
  }

  it('draws speech inside the spine with empty spine lines around it', () => {
    // Part 1 of the new spec: one bar-prefixed line per text line, the group
    // surrounded by empty spine lines (a bar alone with no content), so
    // speech never breaks the spine.
    expect(spineSpeechLines('done')).toEqual(['│', '│ done', '│']);
    expect(spineSpeechLines('first\nsecond')).toEqual([
      '│',
      '│ first',
      '│ second',
      '│',
    ]);
    expect(spineSpeechLines('  ')).toEqual([]);
    expect(spineSpeechLines('')).toEqual([]);
    expect(spineSpeechLines(null)).toEqual([]);
    // Every speech line stays on the bar — the spine is never broken.
    for (const line of spineSpeechLines('a\nb')) {
      expect(line.startsWith('│')).toBe(true);
    }
    // The renderer set exposes it for both timeline styles: nested keeps the
    // indented speech lines; single draws the bar-prefixed spine speech.
    expect(createRenderers({}).spacedSpeech('done')).toEqual([
      '│',
      '│ done',
      '│',
    ]);
    expect(
      createRenderers({ timelineStyle: 'nested' }).spacedSpeech('done')
    ).toEqual(['  done']);
    expect(
      createRenderers({ timelineStyle: 'nested' }).spacedSpeech('')
    ).toEqual([]);
  });

  it('renders the no-output marker inside the spine', () => {
    // Part 2 of the new spec: a round with neither speech nor tool calls
    // draws an explicit bar-prefixed (no output) line instead of silence.
    expect(noOutputLine()).toBe('│ (no output)');
    expect(createRenderers({}).noOutput()).toBe('│ (no output)');
  });

  it('renders the T-shaped handoff separator between bar spine lines', () => {
    // Part 4 of the new spec: a proper T junction — tee connector plus a
    // fixed 50-character run of dashes — surrounded by bar spine lines,
    // never by completely empty lines.
    expect(handoffSeparatorLines()).toEqual([
      '│',
      '├─────────────────────────────────────────────────',
      '│',
    ]);
    expect(createRenderers({}).handoffSeparator()).toEqual([
      '│',
      '├─────────────────────────────────────────────────',
      '│',
    ]);
    // Deterministic width: the tee connector plus 49 dashes = 50 characters.
    expect(HANDOFF_SEPARATOR_WIDTH).toBe(50);
    expect('├─────────────────────────────────────────────────'.length).toBe(
      50
    );
    expect(
      '├─────────────────────────────────────────────────'.startsWith('├')
    ).toBe(true);
    expect('├─────────────────────────────────────────────────'.slice(1)).toBe(
      '─'.repeat(49)
    );
    // The plain session separator stays an empty line for non-agent seams.
    expect(sessionSeparator()).toBe('');
  });

  it('emits the command block as one piece so speech never wedges the marker', () => {
    // Part 3 of the new spec: the command line attaches to the spine line
    // above it (no empty line before it), then the empty line separates it
    // from the output, and the closing sequence (output, empty, marker, spine
    // resume — marker adjacent to the spine) is emitted in one array, so no
    // speech block can sit between the marker and the spine.
    const block = toolResultLines('shell', JSON.stringify({ command: 'ls' }), {
      ok: true,
      output: 'out',
    });
    expect(block[0]).toBe('$ ls');
    expect(block[1]).toBe('');
    expect(block[2]).toBe('out');
    expect(block.at(-1)).toBe('│');
    const markerIndex = block.indexOf('✓');
    // No empty line between the marker and the spine resume.
    expect(block[markerIndex + 1]).toBe('│');
  });

  it('strips raw JSON by default, keeps it when embedJson is true', () => {
    expect(toolCallLine('run_shell_command', '{"command":"git status"}')).toBe(
      '$ git status'
    );
    expect(toolCallLine('read_file', '{"path":"notes.txt"}')).toBe(
      '$ read notes.txt'
    );
    expect(toolCallLine('shell', '{"command":"pwd"}')).toBe('$ pwd');
    expect(toolCallLine('bash', '{"command":"ls -la"}')).toBe('$ ls -la');
    expect(toolCallLine('write_file', '{"path":"a.txt","content":"x"}')).toBe(
      '$ write a.txt'
    );
    expect(toolCallLine('search', '{"query":"hello","limit":3}')).toBe(
      '$ search hello'
    );
    const raw = { embedJson: true };
    expect(toolCallLine('read_file', '{"path":"notes.txt"}', raw)).toBe(
      '$ read {"path":"notes.txt"}'
    );
    // Command lines print the full command with no truncation — not even in
    // the embedJson rendering, where the raw arguments JSON stays complete.
    const longCommand = `gh api repos/acme/demo/pulls/1/comments --method POST -f body=${'x'.repeat(500)}`;
    const full = toolCallLine(
      'run_shell_command',
      JSON.stringify({ command: longCommand })
    );
    expect(full).toBe(`$ ${longCommand}`);
    expect(full).not.toContain('…');
    const longArgs = toolCallLine(
      'write_file',
      JSON.stringify({ path: 'a.txt', content: 'x'.repeat(500) }),
      raw
    );
    expect(longArgs.startsWith('$ write ')).toBe(true);
    expect(longArgs).not.toContain('…');
    expect(longArgs).toContain('x'.repeat(500));
  });

  it('flattens newlines but never truncates command text', () => {
    expect(flattenText('short')).toBe('short');
    expect(flattenText('line one\nline two')).toBe('line one line two');
    const long = flattenText('x'.repeat(500));
    expect(long).toHaveLength(500);
    expect(long).not.toContain('…');
    const longResult = toolResultLines(
      'shell',
      JSON.stringify({ command: 'yes' }),
      { ok: true, output: 'y'.repeat(500) }
    );
    // The narration line is flattened into a single line; the command line
    // itself is never truncated.
    expect(longResult[2]).toContain('y'.repeat(500));
    expect(longResult[2]).not.toContain('…');
    // The empty line separating the command from its output sits at index 1.
    expect(longResult[1]).toBe('');
  });
});

describe('natural-language-console nested timeline style', () => {
  it('renders connectors, elbow footer and strips raw JSON', () => {
    const r = createRenderers({ timelineStyle: 'nested' });
    expect(r.call('run_shell_command', '{"command":"ls"}')).toBe('├─ $ ls');
    expect(
      r.result('shell', '{"command":"ls"}', { ok: true, output: 'out' })
    ).toEqual(['│    $ ls', '│    ', '│    out', '│    ', '│    ✓', '│ └─ │']);
    expect(r.footer('qwen', true, 'settled')).toEqual([
      '└─ ✓ agent     qwen',
      '   verdict   succeeded — settled',
    ]);
    expect(r.speech('done')).toEqual(['  done']);
    expect(r.call('write_file', '{"path":"a.txt","content":"x"}')).toBe(
      '├─ $ write a.txt'
    );
    expect(createRenderers({}).call('read_file', '{"path":"n.txt"}')).toBe(
      '$ read n.txt'
    );
  });
});

describe('natural-language-mode console narration', () => {
  guardFetchStub();
  // Streamed blocks asserted exactly: single-layer order, the T-shaped
  // handoff separator between agent sections, nothing printed twice.
  const failedBlock = (target) => [
    `│ agent     ${target}`,
    '│ error     endpoint not configured',
    '✗',
    `│ agent     ${target}`,
    '│ error     failed — endpoint not configured',
  ];
  const streamedBlock = (target, short, url) => [
    `│ agent     ${target}`,
    `│ endpoint  ${url}`,
    // The command block breaks the spine: the dollar command attaches to the
    // spine line above it, then empty line, output, empty line, marker, spine
    // resume — marker adjacent to the spine (new spec, part 3).
    `$ write ${short}.txt`,
    '',
    `${short}.txt (1 bytes written)`,
    '',
    '✓',
    '│',
    // The agent's final speech sits inside the spine the same way.
    '│',
    `│ ${short} done`,
    '│',
    '✓',
    `│ agent     ${target}`,
    '│ verdict   succeeded — settled after 2 round(s)',
  ];

  it('renders each unconfigured target once as a failed session block', async () => {
    const logDir = tempDir();
    const notes = [];
    const config = {
      ...plainConfig(logDir),
      targets: ['formal-ai', 'qwen'],
      timeoutMs: 5000,
    };
    await runNaturalLanguageMode({
      request: 'list me files',
      config,
      note: (m) => notes.push(m),
    });
    expect(notes).toEqual([
      ...failedBlock('formal-ai'),
      // T-shaped handoff separator: bar spine, 50-char tee run, bar spine
      // (part 4) — never completely empty lines.
      '│',
      '├─────────────────────────────────────────────────',
      '│',
      ...failedBlock('qwen'),
      '│',
      '│ verdict   succeeded',
      '│ calls     0 (0 ok, 0 failed)',
      '│ logged    formal-ai, qwen',
      `│ logs      ${logDir}`,
    ]);
    cleanup(logDir);
  });

  it('draws the T-shaped handoff separator between agent sections', async () => {
    const tmp = tempDir();
    const logDir = tempDir();
    stubFetch(async () => stopResponse('done'));
    const notes = [];
    await runNaturalLanguageMode({
      request: 'say done',
      config: agentConfig(logDir),
      cwd: tmp,
      note: (m) => notes.push(m),
    });
    const handoffIndex = notes.indexOf(
      '├─────────────────────────────────────────────────'
    );
    expect(handoffIndex).toBeGreaterThan(0);
    // The separator sits between bar spine lines above and below — no
    // completely empty lines around it — and is exactly 50 characters wide.
    expect(notes[handoffIndex - 1]).toBe('│');
    expect(notes[handoffIndex + 1]).toBe('│');
    expect(notes[handoffIndex]).toBe(
      '├─────────────────────────────────────────────────'
    );
    expect(notes[handoffIndex].length).toBe(50);
    // Only one handoff: between the two agent sections.
    expect(
      notes.filter(
        (line) => line === '├─────────────────────────────────────────────────'
      )
    ).toHaveLength(1);
    cleanup(tmp);
    cleanup(logDir);
  });

  it('renders a failed-only session as failed, not succeeded', async () => {
    const tmp = tempDir();
    const logDir = tempDir();
    // Round 1: a fabricated command fails with exit 127. Round 2 settles with
    // no speech — no real work, so the verdict must not claim success.
    stubFetch(async (_url, init) =>
      stubPayload(init).messages.length === 1
        ? toolCallResponse('c1', 'run_shell_command', {
            command: 'nl-fabricated-command',
          })
        : stopResponse('')
    );
    const notes = [];
    const summary = await runNaturalLanguageMode({
      request: 'run the fabricated command',
      config: {
        ...plainConfig(logDir),
        targets: ['formal-ai'],
        agentTargets: ['formal-ai'],
        formalAiBaseUrl: 'http://formal-ai.test/v1',
        timeoutMs: 5000,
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

  it('renders no progress when a session settles with no work at all', async () => {
    const tmp = tempDir();
    const logDir = tempDir();
    stubFetch(async () => stopResponse(''));
    const notes = [];
    const summary = await runNaturalLanguageMode({
      request: 'do nothing useful',
      config: {
        ...plainConfig(logDir),
        targets: ['formal-ai'],
        agentTargets: ['formal-ai'],
        formalAiBaseUrl: 'http://formal-ai.test/v1',
        timeoutMs: 5000,
      },
      cwd: tmp,
      note: (m) => notes.push(m),
    });
    expect(summary.succeeded).toBe(false);
    expect(notes).toContain(
      '│ verdict   no progress — settled after 1 round(s)'
    );
    expect(notes).toContain('│ verdict   failed');
    expect(notes).toContain('│ authority formal-ai (no progress)');
    cleanup(tmp);
    cleanup(logDir);
  });

  it('draws the no-output marker for a settled round with no speech or calls', async () => {
    const tmp = tempDir();
    const logDir = tempDir();
    stubFetch(async () => stopResponse(''));
    const notes = [];
    await runNaturalLanguageMode({
      request: 'say nothing',
      config: {
        ...plainConfig(logDir),
        targets: ['formal-ai'],
        agentTargets: ['formal-ai'],
        formalAiBaseUrl: 'http://formal-ai.test/v1',
        timeoutMs: 5000,
      },
      cwd: tmp,
      note: (m) => notes.push(m),
    });
    // Part 2: the emptiness is visible as an explicit spine line instead of
    // a bare verdict.
    expect(notes).toContain('│ (no output)');
    cleanup(tmp);
    cleanup(logDir);
  });

  it('streams each session live in configured order, header to footer', async () => {
    const tmp = tempDir();
    const logDir = tempDir();
    stubFetch(async (_url, init) => {
      const payload = stubPayload(init);
      const short = payload.model === 'formal-ai' ? 'formal' : 'qwen';
      return payload.messages.length === 1
        ? toolCallResponse(`${short}1`, 'write_file', {
            path: `${short}.txt`,
            content: 'x',
          })
        : stopResponse(`${short} done`);
    });
    const notes = [];
    const config = agentConfig(logDir);
    const note = (message) => notes.push(message);
    await runNaturalLanguageMode({
      request: 'write the notes',
      config,
      cwd: tmp,
      note,
    });
    expect(notes).toEqual([
      ...streamedBlock('formal-ai', 'formal', 'http://formal-ai.test/v1'),
      '│',
      '├─────────────────────────────────────────────────',
      '│',
      ...streamedBlock('qwen', 'qwen', 'http://qwen.test/v1'),
      '│',
      '│ verdict   succeeded',
      '│ calls     2 (2 ok, 0 failed)',
      '│ logged    formal-ai, qwen',
      '│ authority qwen (succeeded)',
      `│ logs      ${logDir}`,
    ]);
    // No line is printed twice in a row except the deliberate adjacency of
    // the block's spine resume and the speech group's leading empty spine
    // line — both are bare `│` bars the spec places back to back.
    cleanup(tmp);
    cleanup(logDir);
  });
});

describe('natural-language-mode target env', () => {
  guardFetchStub();
  // The declared per-target env rides in the chat request body as an `env`
  // field. The formal-ai endpoint was verified with curl to tolerate the extra
  // field, so it is sent; an empty declaration omits the field entirely.
  it('sends a non-empty declared env in the chat request body', async () => {
    const tmp = tempDir();
    const logDir = tempDir();
    const payloads = [];
    stubFetch(async (_url, init) => {
      payloads.push(stubPayload(init));
      return stopResponse('done');
    });
    const config = {
      ...plainConfig(logDir),
      targets: ['formal-ai'],
      formalAiBaseUrl: 'http://formal-ai.test/v1',
      timeoutMs: 5000,
      targetEnv: { 'formal-ai': { FORMAL_AI_INSTALL_GRANT: 'workspace' } },
    };
    await runNaturalLanguageMode({
      request: 'grant me the workspace',
      config,
      cwd: tmp,
    });
    expect(payloads).toHaveLength(1);
    expect(payloads[0].env).toEqual({ FORMAL_AI_INSTALL_GRANT: 'workspace' });
    cleanup(tmp);
    cleanup(logDir);
  });

  it('sends the shipped default grant when a target declares none', async () => {
    // Undeclared targets fall back to the shipped default grants: formal-ai is
    // granted full workspace permissions by default (qwen needs none because
    // its tool permissions are granted client-side, so its env stays omitted).
    const tmp = tempDir();
    const logDir = tempDir();
    const payloads = [];
    stubFetch(async (_url, init) => {
      payloads.push(stubPayload(init));
      return stopResponse('done');
    });
    const config = {
      ...plainConfig(logDir),
      targets: ['formal-ai'],
      formalAiBaseUrl: 'http://formal-ai.test/v1',
      timeoutMs: 5000,
    };
    await runNaturalLanguageMode({
      request: 'no grant here',
      config,
      cwd: tmp,
    });
    expect(payloads[0].env).toEqual({ FORMAL_AI_INSTALL_GRANT: 'workspace' });
    cleanup(tmp);
    cleanup(logDir);
  });

  it('omits the env field when a target has no default grant', async () => {
    // qwen declares nothing and gets no default grant, so its env field is
    // omitted entirely.
    const tmp = tempDir();
    const logDir = tempDir();
    const payloads = [];
    stubFetch(async (_url, init) => {
      payloads.push(stubPayload(init));
      return stopResponse('done');
    });
    const config = {
      ...plainConfig(logDir),
      targets: ['qwen'],
      qwenBaseUrl: 'http://qwen.test/v1',
      timeoutMs: 5000,
    };
    await runNaturalLanguageMode({
      request: 'no grant here',
      config,
      cwd: tmp,
    });
    expect(payloads[0].env).toBeUndefined();
    cleanup(tmp);
    cleanup(logDir);
  });
});

describe('natural-language-console issue-96 timeline spacing', () => {
  guardFetchStub();
  it('mirrors the documented example shape', async () => {
    const tmp = tempDir();
    const logDir = tempDir();
    stubFetch(async (_url, init) => {
      const payload = stubPayload(init);
      return payload.messages.length === 1
        ? toolCallResponse('c1', 'run_shell_command', {
            command: 'echo a.lino',
          })
        : stopResponse('done');
    });
    const notes = [];
    await runNaturalLanguageMode({
      request: 'audit the statement',
      config: {
        ...plainConfig(logDir),
        targets: ['formal-ai'],
        agentTargets: ['formal-ai'],
        formalAiBaseUrl: 'http://formal-ai.test/v1',
        timeoutMs: 5000,
      },
      cwd: tmp,
      note: (m) => notes.push(m),
    });
    // The documented shape, block by block: header metadata lines, the
    // command block breaking the spine (command attached straight to the
    // spine line above it, empty line, output, empty line, marker, spine
    // resume — marker adjacent to the spine), then the speech inside the
    // spine; the footer metadata lines and the summary follow (asserted by
    // the narration tests above).
    expect(notes.slice(0, 7)).toEqual([
      '│ agent     formal-ai',
      '│ endpoint  http://formal-ai.test/v1',
      '$ echo a.lino',
      '',
      'a.lino',
      '',
      '✓',
    ]);
    cleanup(tmp);
    cleanup(logDir);
  });

  it('attaches the command line to the spine and resumes after the marker', () => {
    // The command line attaches straight to the spine line above it: no empty
    // line before it; the empty line sits between the command and the output.
    expect(sessionSeparator()).toBe('');
    expect(
      toolResultLines('shell', JSON.stringify({ command: 'echo hi' }), {
        ok: true,
        output: 'first',
      })
    ).toEqual(['$ echo hi', '', 'first', '', '✓', '│']);
    expect(
      toolResultLines('shell', JSON.stringify({ command: 'seq 3' }), {
        ok: true,
        output: JSON.stringify({ stdout: 'l1\nl2\nl3' }),
      })
    ).toEqual(['$ seq 3', '', 'l1', 'l2', 'l3', '', '✓', '│']);
  });
});

describe('natural-language-console agentVerdict delegated dispatch', () => {
  const detail = 'settled after 1 round(s)';

  it('succeeds a delegated settled answer with no visible tool calls', () => {
    // The agent-commander wrapper runs the target's agentic work internally,
    // so the mode loop sees a settled answer but zero tool calls. That settled
    // answer is the work product, not a false "no tool calls" failure.
    const progress = {
      okCalls: 0,
      failedCalls: 0,
      speech: 'The UTC time is 01:00:55.',
      delegated: true,
    };
    expect(agentVerdict(true, progress, detail)).toEqual({
      verdict: 'succeeded',
      detail,
    });
  });

  it('still fails a non-delegated session that only answers', () => {
    const progress = {
      okCalls: 0,
      failedCalls: 0,
      speech: 'I think the answer is 42.',
    };
    expect(agentVerdict(true, progress, detail)).toEqual({
      verdict: 'failed',
      detail: `no tool calls, ${detail}`,
    });
  });

  it('succeeds a delegated dispatch that also made visible tool calls', () => {
    const progress = {
      okCalls: 1,
      failedCalls: 0,
      speech: 'done',
      delegated: true,
    };
    expect(agentVerdict(true, progress, detail)).toEqual({
      verdict: 'succeeded',
      detail,
    });
  });

  it('fails a delegated dispatch whose only visible tool calls failed', () => {
    const progress = {
      okCalls: 0,
      failedCalls: 2,
      speech: 'done',
      delegated: true,
    };
    expect(agentVerdict(true, progress, detail)).toEqual({
      verdict: 'failed',
      detail: `all 2 tool call(s) failed, ${detail}`,
    });
  });

  it('fails when the receipt did not settle, even if delegated', () => {
    const progress = {
      okCalls: 0,
      failedCalls: 0,
      speech: 'partial',
      delegated: true,
    };
    expect(agentVerdict(false, progress, detail)).toEqual({
      verdict: 'failed',
      detail,
    });
  });
});
