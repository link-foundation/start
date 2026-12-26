import { describe, it, expect, afterEach } from 'bun:test';
import fs from 'node:fs';
import path from 'node:path';

import { HANDOFF_SEPARATOR_WIDTH } from '../src/lib/output-blocks.js';
import {
  promptFolderName,
  promptMarkdown,
  resolveTaskDir,
} from '../src/lib/natural-language-store.js';
import {
  slugifyRequest,
  runNaturalLanguageMode,
  executeToolCall,
  parseToolCallArguments,
  runAgentTarget,
  AGENT_TOOLS,
  SLUG_BYTE_LIMIT,
  TRUNCATION_MARKER,
} from '../src/lib/natural-language-mode.js';
import {
  agentConfig,
  cleanup,
  jsonResponse,
  plainConfig,
  posix,
  stopResponse,
  tempDir,
  toolCallResponse,
} from './natural-language-mode-helpers.js';

describe('natural-language-mode slugifyRequest', () => {
  it('kebab-cases, lowercases and collapses separator runs', () => {
    expect(slugifyRequest('list me files')).toBe('list-me-files');
    expect(slugifyRequest('  Clean   UP /tmp  ')).toBe('clean-up-tmp');
  });

  it('keeps short names and falls back to task for an empty slug', () => {
    for (const [text, expected] of [
      ['hi', 'hi'],
      ['ls', 'ls'],
      ['a', 'a'],
      ['!!!', 'task'],
      ['', 'task'],
    ]) {
      expect(slugifyRequest(text)).toBe(expected);
    }
  });

  it('keeps names within the byte limit unchanged', () => {
    expect(slugifyRequest('clean up the temporary build artifacts')).toBe(
      'clean-up-the-temporary-build-artifacts'
    );
  });

  it('truncates over-long names keeping leading and trailing words', () => {
    const slug = slugifyRequest(
      Array.from({ length: 60 }, () => 'word').join(' ')
    );
    expect(Buffer.byteLength(slug, 'utf8')).toBeLessThanOrEqual(
      SLUG_BYTE_LIMIT
    );
    expect(slug).toContain(TRUNCATION_MARKER);
    expect(slug.startsWith('word')).toBe(true);
    expect(slug.endsWith('word')).toBe(true);
  });
});

describe('natural-language-mode promptFolderName', () => {
  it('returns base when free, else appends -2, -3', () => {
    expect(promptFolderName('list-me-files', () => false)).toBe(
      'list-me-files'
    );
    const taken = new Set(['list-me-files', 'list-me-files-2']);
    expect(promptFolderName('list-me-files', (n) => taken.has(n))).toBe(
      'list-me-files-3'
    );
  });
});

describe('natural-language-mode promptMarkdown', () => {
  it('records the request as a fenced block', () => {
    const md = promptMarkdown('list me files');
    expect(md).toContain('# list me files');
    expect(md).toContain('```text');
    expect(md).toContain('list me files');
  });
});

describe('natural-language-mode resolveTaskDir', () => {
  function seedTaskDir(tmp, request) {
    const task = resolveTaskDir(tmp, request);
    fs.mkdirSync(task.dir, { recursive: true });
    fs.writeFileSync(path.join(task.dir, 'prompt.md'), promptMarkdown(request));
    return task;
  }

  it('reports a fresh dir when the prompt is new', () => {
    const tmp = tempDir();
    const r = resolveTaskDir(tmp, 'list me files');
    expect(r.name).toBe('list-me-files');
    expect(r.reused).toBe(false);
    expect(fs.existsSync(path.join(r.dir, 'prompt.md'))).toBe(false);
    cleanup(tmp);
  });

  it('reuses the folder for the same prompt', () => {
    const tmp = tempDir();
    seedTaskDir(tmp, 'list me files');
    const second = resolveTaskDir(tmp, 'list me files');
    expect(second.reused).toBe(true);
    expect(second.name).toBe('list-me-files');
    cleanup(tmp);
  });

  it('numbers a different prompt with the same slug', () => {
    const tmp = tempDir();
    seedTaskDir(tmp, 'list me files');
    const second = resolveTaskDir(tmp, 'list me! files');
    expect(second.reused).toBe(false);
    expect(second.name).toBe('list-me-files-2');
    cleanup(tmp);
  });
});

describe('natural-language-mode runNaturalLanguageMode', () => {
  it('records a per-task folder with prompt.md and target log subfolders', async () => {
    const tmp = tempDir();
    const config = {
      ...plainConfig(tmp),
      targets: ['formal-ai', 'qwen'],
      prDir: null,
    };
    const summary = await runNaturalLanguageMode({
      request: 'list me files',
      config,
    });
    expect(summary.taskName).toBe('list-me-files');
    expect(summary.reused).toBe(false);
    expect(summary.results).toHaveLength(2);
    for (const r of summary.results) {
      expect(fs.existsSync(r.logPath)).toBe(true);
      expect(r.error).toBe('endpoint not configured');
    }
    cleanup(tmp);
  });

  it('reports failed target log writes and persists the unsummarized transcript', async () => {
    const tmp = tempDir();
    const config = { ...plainConfig(tmp), targets: ['qwen'] };
    const first = await runNaturalLanguageMode({ request: 'blocked', config });
    cleanup(path.join(first.taskDir, 'qwen'));
    fs.writeFileSync(
      path.join(first.taskDir, 'qwen'),
      'block directory creation'
    );
    const second = await runNaturalLanguageMode({ request: 'blocked', config });
    expect(second.failures).toBe(1);
    expect(second.succeeded).toBe(false);
    const transcripts = fs
      .readdirSync(first.taskDir)
      .filter((name) => name.endsWith('.cli-output.log'));
    expect(transcripts).toHaveLength(2);
    for (const file of transcripts) {
      const text = fs.readFileSync(path.join(first.taskDir, file), 'utf8');
      expect(text).toContain('endpoint not configured');
      expect(text).toContain('qwen');
    }
    cleanup(tmp);
  });

  it('runs targets sequentially by default, in configured order', async () => {
    const tmp = tempDir();
    const order = [];
    const config = {
      ...plainConfig(tmp),
      targets: ['formal-ai', 'qwen'],
      executionMode: 'sequential',
      timeoutMs: 5000,
    };
    const summary = await runNaturalLanguageMode({
      request: 'ordered task',
      config,
      note: (message) => {
        const match = /^│ agent {5}([a-z-]+)$/.exec(message);
        if (match && !order.includes(match[1])) {
          order.push(match[1]);
        }
      },
    });
    expect(order).toEqual(['formal-ai', 'qwen']);
    expect(summary.results.map((r) => r.target)).toEqual(['formal-ai', 'qwen']);
    cleanup(tmp);
  });

  it('reuses the folder and accumulates logs for the same task', async () => {
    const tmp = tempDir();
    const config = { ...plainConfig(tmp), targets: ['qwen'] };
    const first = await runNaturalLanguageMode({
      request: 'list me files',
      config,
    });
    const second = await runNaturalLanguageMode({
      request: 'list me files',
      config,
    });
    expect(second.reused).toBe(true);
    expect(second.taskDir).toBe(first.taskDir);
    const qwenLogs = fs.readdirSync(path.join(second.taskDir, 'qwen'));
    expect(qwenLogs).toHaveLength(2);
    cleanup(tmp);
  });
});

describe('natural-language-mode parseToolCallArguments', () => {
  it('parses valid JSON object arguments', () => {
    expect(
      parseToolCallArguments({ function: { arguments: '{"command":"ls"}' } })
    ).toEqual({ command: 'ls' });
  });

  it('falls back to an empty object for malformed or non-object input', () => {
    expect(
      parseToolCallArguments({ function: { arguments: 'not json' } })
    ).toEqual({});
    expect(
      parseToolCallArguments({ function: { arguments: '[1,2]' } })
    ).toEqual({});
    expect(parseToolCallArguments({})).toEqual({});
  });
});

posix('natural-language-mode executeToolCall shell', () => {
  it('runs a command and returns a success receipt without stderr on success', async () => {
    const tmp = tempDir();
    const result = await executeToolCall(
      {
        function: {
          name: 'run_shell_command',
          arguments: JSON.stringify({ command: 'echo hello' }),
        },
      },
      tmp
    );
    expect(result.ok).toBe(true);
    const receipt = JSON.parse(result.output);
    expect(receipt.exit_code).toBe(0);
    expect(receipt.stdout.trim()).toBe('hello');
    expect(receipt.stderr).toBeUndefined();
    cleanup(tmp);
  });

  it('accepts shell alias names', async () => {
    const tmp = tempDir();
    for (const name of ['shell', 'bash']) {
      const result = await executeToolCall(
        { function: { name, arguments: JSON.stringify({ command: 'true' }) } },
        tmp
      );
      expect(result.ok).toBe(true);
    }
    cleanup(tmp);
  });

  it('reports failure receipts with stderr when the command fails', async () => {
    const tmp = tempDir();
    const result = await executeToolCall(
      {
        function: {
          name: 'run_shell_command',
          arguments: JSON.stringify({ command: 'echo oops >&2; exit 3' }),
        },
      },
      tmp
    );
    expect(result.ok).toBe(false);
    const receipt = JSON.parse(result.output);
    expect(receipt.exit_code).toBe(3);
    expect(receipt.stderr.trim()).toBe('oops');
    cleanup(tmp);
  });

  it('marks timed-out commands and reports ok=false', async () => {
    const tmp = tempDir();
    const result = await executeToolCall(
      {
        function: {
          name: 'run_shell_command',
          arguments: JSON.stringify({ command: 'sleep 5' }),
        },
      },
      tmp,
      100
    );
    expect(result.ok).toBe(false);
    const receipt = JSON.parse(result.output);
    expect(receipt.timed_out).toBe(true);
    expect(receipt.error).toContain('timed out');
    cleanup(tmp);
  });

  it('rejects empty commands without running anything', async () => {
    const tmp = tempDir();
    const result = await executeToolCall(
      {
        function: {
          name: 'run_shell_command',
          arguments: JSON.stringify({ command: '  ' }),
        },
      },
      tmp
    );
    expect(result.ok).toBe(false);
    expect(JSON.parse(result.output).error).toBe('empty command');
    cleanup(tmp);
  });
});

describe('natural-language-mode executeToolCall files', () => {
  it('requires explicit string content before truncating a file', async () => {
    const tmp = tempDir();
    const file = path.join(tmp, 'note');
    const write = (content) =>
      executeToolCall(
        {
          function: {
            name: 'write_file',
            arguments: JSON.stringify({ path: 'note', content }),
          },
        },
        tmp
      );
    try {
      fs.writeFileSync(file, 'keep');
      for (const content of [undefined, null, 123, {}]) {
        expect((await write(content)).ok).toBe(false);
        expect(fs.readFileSync(file, 'utf8')).toBe('keep');
      }
      expect((await write('')).ok).toBe(true);
      expect(fs.statSync(file).size).toBe(0);
    } finally {
      cleanup(tmp);
    }
  });

  it('preserves non-UTF-8 bytes when a text edit would corrupt them', async () => {
    const tmp = tempDir();
    const file = path.join(tmp, 'data');
    const bytes = Buffer.from([97, 255, 98]);
    try {
      fs.writeFileSync(file, bytes);
      const result = await executeToolCall(
        {
          function: {
            name: 'edit',
            arguments: JSON.stringify({
              path: 'data',
              old_string: 'a',
              new_string: 'x',
            }),
          },
        },
        tmp
      );
      expect(result.ok).toBe(false);
      expect(fs.readFileSync(file)).toEqual(bytes);
    } finally {
      cleanup(tmp);
    }
  });

  it('writes files, creating parent directories, with a success receipt', async () => {
    const tmp = tempDir();
    const call = (name, args) => ({
      function: { name, arguments: JSON.stringify(args) },
    });
    const result = await executeToolCall(
      call('write_file', { path: 'nested/proof.txt', content: 'hello world' }),
      tmp
    );
    expect(result.ok).toBe(true);
    expect(fs.readFileSync(path.join(tmp, 'nested/proof.txt'), 'utf8')).toBe(
      'hello world'
    );
    const receipt = JSON.parse(result.output);
    expect(receipt.exit_code).toBe(0);
    expect(receipt.path).toBe('nested/proof.txt');
    cleanup(tmp);
  });

  it('reads files and attaches source_read metadata for the planner', async () => {
    const tmp = tempDir();
    fs.writeFileSync(path.join(tmp, 'proof.txt'), 'hello world', 'utf8');
    const result = await executeToolCall(
      {
        function: {
          name: 'read_file',
          arguments: JSON.stringify({ path: 'proof.txt' }),
        },
      },
      tmp
    );
    expect(result.ok).toBe(true);
    const receipt = JSON.parse(result.output);
    expect(receipt.content).toBe('hello world');
    expect(receipt.success).toBe(true);
    expect(receipt.exit_code).toBe(0);
    expect(result.sourceRead).toEqual({
      path: 'proof.txt',
      success: true,
      complete: true,
      format: 'raw',
    });
    cleanup(tmp);
  });

  it('reports missing reads as failures with source_read error metadata', async () => {
    const tmp = tempDir();
    const result = await executeToolCall(
      {
        function: {
          name: 'read_file',
          arguments: JSON.stringify({ path: 'absent.txt' }),
        },
      },
      tmp
    );
    expect(result.ok).toBe(false);
    expect(result.sourceRead.success).toBe(false);
    expect(result.sourceRead.error).toContain('ENOENT');
    cleanup(tmp);
  });

  it('rejects unsupported tools with an error receipt', async () => {
    const tmp = tempDir();
    const result = await executeToolCall(
      { function: { name: 'delete_everything', arguments: '{}' } },
      tmp
    );
    expect(result.ok).toBe(false);
    expect(JSON.parse(result.output).error).toContain('unsupported tool');
    cleanup(tmp);
  });
});

describe('natural-language-mode runAgentTarget', () => {
  const realFetch = globalThis.fetch;

  afterEach(() => {
    globalThis.fetch = realFetch;
  });

  it('advertises the tool set, executes planned calls, and feeds results back', async () => {
    const tmp = tempDir();
    const payloads = [];
    globalThis.fetch = async (url, init) => {
      payloads.push(JSON.parse(init.body));
      if (payloads.length === 1) {
        return toolCallResponse('call-1', 'write_file', {
          path: 'proof.txt',
          content: 'hello world',
        });
      }
      if (payloads.length === 2) {
        return toolCallResponse('call-2', 'read_file', { path: 'proof.txt' });
      }
      return stopResponse('done');
    };
    const notes = [];
    const agent = await runAgentTarget(
      'http://example.test/v1',
      'formal-ai',
      'create proof.txt',
      {
        cwd: tmp,
        timeoutMs: 5000,
        note: (message) => notes.push(message),
      }
    );
    const joined = notes.join('\n');
    expect(joined).toContain('$ write proof.txt');
    expect(joined).toContain('$ read proof.txt');
    expect(joined).toContain('\n✓\n');
    expect(joined.match(/^✓$/gm).length).toBeGreaterThanOrEqual(2);
    expect(payloads[0].tools).toEqual(AGENT_TOOLS);
    expect(payloads[0].tool_choice).toBe('auto');
    // No declared env: the request body carries no env field, so the plain
    // request shape stays byte-identical.
    expect(payloads[0].env).toBeUndefined();
    // The second request carries the assistant tool-call message, the tool
    // result, and formal-ai's seeded continuation cue ("please continue"),
    // which its `agentic_continuation` rule matches as a whole message,
    // restoring the task from the dialog history so the target keeps planning.
    // A restated-task nudge does not match the cue and drifts into stray
    // commands (bare `git` after a successful `git log`).
    const roles = payloads[1].messages.map((message) => message.role);
    expect(roles).toEqual(['user', 'assistant', 'tool', 'user']);
    expect(payloads[1].messages[2].tool_call_id).toBe('call-1');
    expect(payloads[1].messages[3].content).toBe('please continue');
    expect(agent.rounds).toHaveLength(3);
    expect(agent.executed).toHaveLength(2);
    expect(agent.executed.every((entry) => entry.ok)).toBe(true);
    expect(fs.readFileSync(path.join(tmp, 'proof.txt'), 'utf8')).toBe(
      'hello world'
    );
    expect(agent.receipt.ok).toBe(true);
    cleanup(tmp);
  });

  it('checks history before executing more tools in the same response', async () => {
    const tmp = tempDir();
    try {
      const read = await toolCallResponse('read', 'read_file', {
        path: 'absent.txt',
      }).json();
      const write = await toolCallResponse('write', 'write_file', {
        path: 'later.txt',
        content: 'unwanted',
      }).json();
      read.choices[0].message.tool_calls.push(
        write.choices[0].message.tool_calls[0]
      );
      globalThis.fetch = async () => jsonResponse(read);
      const agent = await runAgentTarget(
        'http://example.test',
        'qwen',
        'test batch',
        {
          cwd: tmp,
          agentHistoryBytes: 1,
          maxRounds: 1,
        }
      );
      expect(agent.stopReason).toBe('history-budget');
      expect(fs.existsSync(path.join(tmp, 'later.txt'))).toBe(false);
      expect(agent.executed.map((entry) => entry.name)).toEqual(['read_file']);
    } finally {
      cleanup(tmp);
    }
  });

  it('does not begin a tool after the response consumed the remaining time', async () => {
    const tmp = tempDir();
    const realNow = Date.now;
    let now = 1000;
    Date.now = () => now;
    try {
      globalThis.fetch = async () => {
        now += 100;
        return toolCallResponse('write', 'write_file', {
          path: 'late.txt',
          content: 'unwanted',
        });
      };
      const agent = await runAgentTarget(
        'http://example.test',
        'qwen',
        'test budget',
        {
          cwd: tmp,
          timeBudgetMs: 50,
          maxRounds: 1,
        }
      );
      expect(agent.stopReason).toBe('time-budget');
      expect(fs.existsSync(path.join(tmp, 'late.txt'))).toBe(false);
      expect(agent.executed).toEqual([]);
    } finally {
      Date.now = realNow;
      cleanup(tmp);
    }
  });

  it('rejects a malformed final response after a successful tool', async () => {
    const tmp = tempDir();
    try {
      fs.writeFileSync(path.join(tmp, 'readme'), 'test');
      let calls = 0;
      globalThis.fetch = async () =>
        ++calls === 1
          ? toolCallResponse('read', 'read_file', { path: 'readme' })
          : new Response('invalid');
      const agent = await runAgentTarget(
        'http://example.test',
        'qwen',
        'read',
        { cwd: tmp, maxRounds: 2 }
      );
      expect(agent.progress.okCalls).toBe(1);
      expect(agent.settled).toBe(false);
      expect(agent.receipt.error).toContain('assistant response');
    } finally {
      cleanup(tmp);
    }
  });

  it('retains the complete last round when reaching the history byte budget', async () => {
    const tmp = tempDir();
    globalThis.fetch = async () =>
      toolCallResponse('c1', 'read_file', { path: 'absent.txt' });
    const agent = await runAgentTarget(
      'http://example.test',
      'formal-ai',
      'loop',
      {
        cwd: tmp,
        agentHistoryBytes: 1,
        maxRounds: 2,
      }
    );
    expect(agent.settled).toBe(false);
    expect(agent.stopReason).toBe('history-budget');
    expect(agent.rounds).toHaveLength(1);
    expect(agent.rounds[0].toolResults).toHaveLength(1);
    cleanup(tmp);
  });

  it('stops at the time budget when the target never stops planning', async () => {
    const tmp = tempDir();
    // Each simulated response consumes one second regardless of how often
    // the implementation checks the deadline.
    let calls = 0;
    const realNow = Date.now;
    Date.now = () => 1_000_000 + calls * 1000;
    globalThis.fetch = async () => {
      calls += 1;
      return toolCallResponse(`call-${calls}`, 'read_file', {
        path: 'absent.txt',
      });
    };
    try {
      const agent = await runAgentTarget(
        'http://example.test/v1',
        'formal-ai',
        'loop task',
        {
          cwd: tmp,
          timeoutMs: 5000,
          timeBudgetMs: 5000,
        }
      );
      expect(calls).toBe(5);
      expect(agent.rounds).toHaveLength(5);
    } finally {
      Date.now = realNow;
    }
    cleanup(tmp);
  });

  it('stops at the hard round cap when the target never stops planning', async () => {
    const tmp = tempDir();
    let calls = 0;
    globalThis.fetch = async () => {
      calls += 1;
      return toolCallResponse(`call-${calls}`, 'read_file', {
        path: 'absent.txt',
      });
    };
    // The planner never stops, so only the hard round cap ends the loop:
    // exactly maxRounds rounds run, the loop stops unsettled with the
    // round-cap reason recorded for the run record.
    const agent = await runAgentTarget(
      'http://example.test/v1',
      'formal-ai',
      'loop task',
      {
        cwd: tmp,
        timeoutMs: 5000,
        maxRounds: 3,
      }
    );
    expect(calls).toBe(3);
    expect(agent.rounds).toHaveLength(3);
    expect(agent.maxRounds).toBe(3);
    expect(agent.settled).toBe(false);
    expect(agent.stopReason).toBe('round-cap');
    cleanup(tmp);
  });

  it('records a failed receipt when the endpoint is unreachable', async () => {
    globalThis.fetch = async () => {
      throw new Error('connection refused');
    };
    const notes = [];
    const agent = await runAgentTarget(
      'http://example.test/v1',
      'formal-ai',
      'task',
      {
        cwd: tempDir(),
        timeoutMs: 5000,
        note: (message) => notes.push(message),
      }
    );
    expect(notes.join('\n')).toContain('round 1 failed — connection refused');
    expect(notes).toContain('✗');
    expect(agent.receipt.ok).toBe(false);
    expect(agent.receipt.error).toBe('connection refused');
    expect(agent.rounds).toHaveLength(1);
    expect(agent.executed).toHaveLength(0);
  });

  it('pairs a failed shell result with its exit code under the call line', async () => {
    const tmp = tempDir();
    let calls = 0;
    globalThis.fetch = async () => {
      calls += 1;
      return calls === 1
        ? toolCallResponse('c1', 'run_shell_command', { command: 'exit 7' })
        : stopResponse('the command failed');
    };
    const notes = [];
    await runAgentTarget('http://example.test/v1', 'formal-ai', 'task', {
      cwd: tmp,
      timeoutMs: 5000,
      note: (message) => notes.push(message),
    });
    const joined = notes.join('\n');
    expect(joined).toMatch(/\$ exit 7/);
    // The command line attaches to the spine line above it (no empty line
    // between them) and exactly one empty line separates it from the output.
    expect(joined).toMatch(/^\$ exit 7\n\n/);
    expect(joined).not.toContain('run_shell_command');
    // The failure marker note is parenthesized: cross, space, exit in parens.
    expect(joined).toContain('✗ (exit 7)');
    cleanup(tmp);
  });

  it('draws the T-shaped handoff separator at the pinned 50-char width', async () => {
    const tmp = tempDir();
    const logDir = tempDir();
    globalThis.fetch = async () => stopResponse('done');
    const notes = [];
    await runNaturalLanguageMode({
      request: 'say done',
      config: agentConfig(logDir),
      cwd: tmp,
      note: (m) => notes.push(m),
    });
    // The separator is a tee connector plus a fixed 50-char run of dashes,
    // surrounded by bar spine lines — never completely empty lines.
    const width = HANDOFF_SEPARATOR_WIDTH;
    expect(width).toBe(50);
    const separators = notes.filter((line) => line.startsWith('├'));
    expect(separators).toHaveLength(1);
    expect(separators[0].length).toBe(50);
    expect(separators[0].slice(1)).toBe('─'.repeat(49));
    cleanup(tmp);
    cleanup(logDir);
  });
});

it('marks a bounded read as incomplete and rejects an expanding edit before writing', async () => {
  const dir = tempDir();
  const file = path.join(dir, 'big.txt');
  const call = (name, args) =>
    executeToolCall(
      {
        function: {
          name,
          arguments: JSON.stringify({ path: 'big.txt', ...args }),
        },
      },
      dir
    );
  try {
    fs.writeFileSync(file, 'a'.repeat(256 * 1024 + 1));
    const read = await call('read_file');
    expect(read.sourceRead.complete).toBe(false);
    expect(JSON.parse(read.output).complete).toBe(false);
    fs.writeFileSync(file, 'abc');
    const edit = await call('edit', {
      old_string: '',
      new_string: 'x',
      replace_all: true,
    });
    expect(edit.ok).toBe(false);
    expect(fs.readFileSync(file, 'utf8')).toBe('abc');
  } finally {
    cleanup(dir);
  }
});

it('fails a requested agent without a transport and keeps a failure receipt', async () => {
  const dir = tempDir();
  try {
    const config = {
      ...plainConfig(dir),
      targets: ['qwen'],
      agentTargets: ['qwen'],
      agentCommander: { available: false, bin: null },
    };
    const run = await runNaturalLanguageMode({ request: 'list', config });
    expect(run.succeeded).toBe(false);
    expect(run.results[0].error).toBe('endpoint not configured');
    expect(fs.existsSync(run.results[0].logPath)).toBe(true);
    const pinned = await runAgentTarget(null, 'qwen', 'required prompt', {
      agentCommander: config.agentCommander,
      contextBudget: 5,
    });
    expect(pinned.stopReason).toBe('context-budget');
    expect(pinned.settled).toBe(false);
  } finally {
    cleanup(dir);
  }
});
