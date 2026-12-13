/**
 * Console-rendering tests for natural-language mode (issue #284).
 *
 * Split out of test/natural-language-mode.js so both files stay under the
 * line cap enforced by check-file-size: the console renderers (single and
 * nested timeline styles, embedded JSON on and off, and the streamed session
 * narration) are asserted here, while the client's execution, storage and tool
 * behavior stay in the mode file.
 */

const { describe, it, expect, afterEach } = require('bun:test');
const fs = require('fs');
const os = require('os');
const path = require('path');

const { runNaturalLanguageMode } = require('../src/lib/natural-language-mode');
const {
  createRenderers,
  roundFailureLines,
  sessionFooterLines,
  sessionHeaderLines,
  sessionSeparator,
  spacedSpeechLines,
  summaryLines,
  spineGuardedNote,
  toolCallLine,
  toolResultLines,
  flattenText,
} = require('../src/lib/natural-language-console');

function tempDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'nl-console-'));
}

function cleanup(dir) {
  fs.rmSync(dir, { recursive: true, force: true });
}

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
      'single-line result',
      toolResultLines({ ok: true, output: 'first' }),
      ['', 'first', '', '✓', '│'],
    ],
    [
      'multi-line result blank-lined around its output',
      toolResultLines({ ok: true, output: 'first\nsecond' }),
      ['', 'first', 'second', '', '✓', '│'],
    ],
    [
      'failed result',
      toolResultLines({ ok: false, output: 'ENOENT: absent.txt' }),
      ['', 'ENOENT: absent.txt', '', '✗', '│'],
    ],
    [
      'failed result exit code, receipt stripped',
      toolResultLines({ ok: false, output: '{"exit_code":3}' }),
      ['', '', '✗ exit 3', '│'],
    ],
    [
      'empty success receipt stripped',
      toolResultLines({ ok: true, output: '{"exit_code":0}' }),
      ['', '', '✓', '│'],
    ],
    [
      'embedded JSON keeps the raw receipt',
      toolResultLines(
        { ok: false, output: '{"exit_code":3}' },
        { embedJson: true }
      ),
      ['', '{"exit_code":3}', '', '✗ exit 3', '│'],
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

  it('emits a lead-in spine line before every command line', () => {
    // The invariant: every dollar-prefixed command line is immediately
    // preceded by a bar spine line, whatever sat before it.
    const guard = spineGuardedNote(() => {});
    const drawn = [];
    const guarded = spineGuardedNote((line) => drawn.push(line));
    guard; // no-op sink is accepted
    guarded('$ echo hi'); // first line: nothing precedes it
    expect(drawn).toEqual(['$ echo hi']);
    // Speech block seam: marker → spine → empty → speech → empty, then the
    // command gets a lead-in spine so it is never bare.
    for (const line of ['', 'done', '', '$ read notes.txt']) {
      guarded(line);
    }
    expect(drawn).toEqual([
      '$ echo hi',
      '',
      'done',
      '',
      '│',
      '$ read notes.txt',
    ]);
    // Already a spine line (closing spine or header separator): no extra line.
    for (const line of ['│', '$ ls']) {
      guarded(line);
    }
    expect(drawn.slice(-2)).toEqual(['│', '$ ls']);
    // Speech seam after a plain footer marker line: lead-in spine again.
    for (const line of ['', '', '✗', '', '', '$ cat a.txt']) {
      guarded(line);
    }
    expect(drawn.slice(-2)).toEqual(['│', '$ cat a.txt']);
  });

  it('keeps the guarded sink idempotent when already wrapped', () => {
    const drawn = [];
    const guarded = spineGuardedNote((line) => drawn.push(line));
    expect(spineGuardedNote(guarded)).toBe(guarded);
  });

  it('separates sessions with an empty bar line', () =>
    expect(sessionSeparator()).toBe('│'));

  it('surrounds every non-empty speech block with one empty line', () => {
    expect(spacedSpeechLines('done')).toEqual(['', 'done', '']);
    expect(spacedSpeechLines('first\nsecond')).toEqual([
      '',
      'first',
      'second',
      '',
    ]);
    expect(spacedSpeechLines('  ')).toEqual([]);
    expect(spacedSpeechLines('')).toEqual([]);
    expect(spacedSpeechLines(null)).toEqual([]);
    // The renderer set exposes it for both timeline styles: nested keeps the
    // indented speech lines inside the same empty-line wrapper.
    expect(createRenderers({}).spacedSpeech('done')).toEqual(['', 'done', '']);
    expect(
      createRenderers({ timelineStyle: 'nested' }).spacedSpeech('done')
    ).toEqual(['', '  done', '']);
    expect(
      createRenderers({ timelineStyle: 'nested' }).spacedSpeech('')
    ).toEqual([]);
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
    const longResult = toolResultLines({ ok: true, output: 'y'.repeat(500) });
    // The narration line is flattened into a single line; the command line
    // itself is never truncated.
    expect(longResult[1]).toContain('y'.repeat(500));
    expect(longResult[1]).not.toContain('…');
  });
});

describe('natural-language-console nested timeline style', () => {
  it('renders connectors, elbow footer and strips raw JSON', () => {
    const r = createRenderers({ timelineStyle: 'nested' });
    expect(r.call('run_shell_command', '{"command":"ls"}')).toBe('├─ $ ls');
    expect(r.result({ ok: true, output: 'out' })).toEqual([
      '│    ',
      '│    out',
      '│    ',
      '│    ✓',
      '│ └─ │',
    ]);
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
  // Streamed blocks asserted exactly: single-layer order, empty bar
  // separators, nothing printed twice.
  const failedBlock = (target) => [
    `│ agent     ${target}`,
    '│ error     endpoint not configured',
    '│',
    '✗',
    `│ agent     ${target}`,
    '│ error     failed — endpoint not configured',
  ];
  const streamedBlock = (target, short, url) => [
    `│ agent     ${target}`,
    `│ endpoint  ${url}`,
    // The header's separator line is the bar spine line: the command line is
    // immediately preceded by a spine (rule 5). After a speech block a lead-in
    // spine is drawn first — asserted in the narration test below.
    '│',
    `$ write ${short}.txt`,
    '',
    `${short}.txt (1 bytes written)`,
    '',
    '✓',
    '│',
    '',
    `${short} done`,
    '',
    '✓',
    `│ agent     ${target}`,
    '│ verdict   succeeded — settled after 2 round(s)',
  ];
  const noConsecutiveDuplicates = (notes) =>
    notes.every((line, i) => i === 0 || line !== notes[i - 1]);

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
      '│',
      ...failedBlock('qwen'),
      '│',
      '│ verdict   succeeded',
      '│ calls     0 (0 ok, 0 failed)',
      '│ logged    formal-ai, qwen',
      `│ logs      ${logDir}`,
    ]);
    // One empty bar line inside each failed session block (header metadata to
    // footer), one between the two sessions, and one opening the summary block.
    expect(notes.filter((message) => message === '│')).toHaveLength(4);
    cleanup(logDir);
  });

  it('keeps a lead-in spine before the command after a speech block', async () => {
    // The seam the invariant closes: marker → closing spine → speech block →
    // the next command line. The speech block never leaves the command line
    // without a leading bar spine line (docs/output-guidelines.md, rule 5).
    const tmp = tempDir();
    const logDir = tempDir();
    const realFetch = globalThis.fetch;
    globalThis.fetch = async (_url, init) => {
      const payload = JSON.parse(init.body);
      return payload.messages.length === 1
        ? toolCallResponse(
            'c1',
            'write_file',
            { path: 'a.txt', content: 'x' },
            'checking'
          )
        : stopResponse('done');
    };
    const notes = [];
    await runNaturalLanguageMode({
      request: 'write a.txt',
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
    // The first round speaks, so the command after the speech block sits
    // behind a lead-in spine line.
    expect(notes).toContain('│');
    const firstCommand = notes.findIndex((line) => line.startsWith('$ '));
    expect(firstCommand).toBeGreaterThan(0);
    expect(notes[firstCommand - 1]).toBe('│');
    // Invariant over the whole stream: every dollar-prefixed command line is
    // immediately preceded by a bar spine line.
    for (const [index, line] of notes.entries()) {
      if (line.startsWith('$ ')) {
        expect(index).toBeGreaterThan(0);
        expect(notes[index - 1]).toBe('│');
      }
    }
    globalThis.fetch = realFetch;
    cleanup(tmp);
    cleanup(logDir);
  });

  it('streams each session live in configured order, header to footer', async () => {
    const tmp = tempDir();
    const logDir = tempDir();
    const realFetch = globalThis.fetch;
    globalThis.fetch = async (_url, init) => {
      const payload = JSON.parse(init.body);
      const short = payload.model === 'formal-ai' ? 'formal' : 'qwen';
      return payload.messages.length === 1
        ? toolCallResponse(`${short}1`, 'write_file', {
            path: `${short}.txt`,
            content: 'x',
          })
        : stopResponse(`${short} done`);
    };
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
      ...streamedBlock('qwen', 'qwen', 'http://qwen.test/v1'),
      '│',
      '│ verdict   succeeded',
      '│ calls     2 (2 ok, 0 failed)',
      '│ logged    formal-ai, qwen',
      '│ authority qwen (succeeded)',
      `│ logs      ${logDir}`,
    ]);
    expect(noConsecutiveDuplicates(notes)).toBe(true);
    globalThis.fetch = realFetch;
    cleanup(tmp);
    cleanup(logDir);
  });
});

describe('natural-language-mode target env', () => {
  // The declared per-target env rides in the chat request body as an `env`
  // field. The formal-ai endpoint was verified with curl to tolerate the extra
  // field, so it is sent; an empty declaration omits the field entirely.
  it('sends a non-empty declared env in the chat request body', async () => {
    const tmp = tempDir();
    const logDir = tempDir();
    const realFetch = globalThis.fetch;
    const payloads = [];
    globalThis.fetch = async (_url, init) => {
      payloads.push(JSON.parse(init.body));
      return stopResponse('done');
    };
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
    globalThis.fetch = realFetch;
    cleanup(tmp);
    cleanup(logDir);
  });

  it('sends the shipped default grant when a target declares none', async () => {
    // Undeclared targets fall back to the shipped default grants: formal-ai is
    // granted full workspace permissions by default (qwen needs none because
    // its tool permissions are granted client-side, so its env stays omitted).
    const tmp = tempDir();
    const logDir = tempDir();
    const realFetch = globalThis.fetch;
    const payloads = [];
    globalThis.fetch = async (_url, init) => {
      payloads.push(JSON.parse(init.body));
      return stopResponse('done');
    };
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
    globalThis.fetch = realFetch;
    cleanup(tmp);
    cleanup(logDir);
  });

  it('omits the env field when a target has no default grant', async () => {
    // qwen declares nothing and gets no default grant, so its env field is
    // omitted entirely.
    const tmp = tempDir();
    const logDir = tempDir();
    const realFetch = globalThis.fetch;
    const payloads = [];
    globalThis.fetch = async (_url, init) => {
      payloads.push(JSON.parse(init.body));
      return stopResponse('done');
    };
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
    globalThis.fetch = realFetch;
    cleanup(tmp);
    cleanup(logDir);
  });
});

describe('natural-language-console issue-96 timeline spacing', () => {
  // The example in docs/case-studies/issue-96/README.md is mirrored exactly:
  // header metadata, an empty bar line, the command, its output, the marker,
  // then the bar metadata lines — and an empty bar line between sessions.
  it('mirrors the documented example shape', async () => {
    const tmp = tempDir();
    const logDir = tempDir();
    const realFetch = globalThis.fetch;
    globalThis.fetch = async (_url, init) => {
      const payload = JSON.parse(init.body);
      return payload.messages.length === 1
        ? toolCallResponse('c1', 'run_shell_command', {
            command: 'echo a.lino',
          })
        : stopResponse('done');
    };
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
    // The documented shape, block by block: header metadata lines, an empty
    // bar line, the dollar-prefixed command, one empty line, its output, one
    // empty line, the closing marker, then the bar spine line; the footer
    // metadata lines and the session separator follow (asserted by the
    // narration tests above).
    expect(notes.slice(0, 9)).toEqual([
      '│ agent     formal-ai',
      '│ endpoint  http://formal-ai.test/v1',
      '│',
      '$ echo a.lino',
      '',
      'a.lino',
      '',
      '✓',
      '│',
    ]);
    globalThis.fetch = realFetch;
    cleanup(tmp);
    cleanup(logDir);
  });

  it('blank-lines output before and after and ends the block with a spine', () => {
    expect(sessionSeparator()).toBe('│');
    expect(toolResultLines({ ok: true, output: 'first' })).toEqual([
      '',
      'first',
      '',
      '✓',
      '│',
    ]);
    expect(
      toolResultLines({
        ok: true,
        output: JSON.stringify({ stdout: 'l1\nl2\nl3' }),
      })
    ).toEqual(['', 'l1', 'l2', 'l3', '', '✓', '│']);
  });
});
