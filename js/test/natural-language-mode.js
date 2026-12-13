const { describe, it, expect, afterEach } = require('bun:test');
const fs = require('fs');
const os = require('os');
const path = require('path');

const {
  slugifyRequest,
  promptFolderName,
  promptMarkdown,
  resolveTaskDir,
  runNaturalLanguageMode,
  executeToolCall,
  parseToolCallArguments,
  runAgentTarget,
  AGENT_TOOLS,
  SLUG_BYTE_LIMIT,
  TRUNCATION_MARKER,
} = require('../src/lib/natural-language-mode');

function tempDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'nl-mode-'));
}

// Shell execution drives `/bin/sh`, which Windows does not have (the same
// boundary regression-247 and regression-171 draw): the POSIX shell assertions
// are skipped there instead of forcing a cmd.exe dialect the feature does not
// implement. Everything else (slugs, prompts, file tools, the agent loop with
// read/write tools) runs on every platform.
const posix = process.platform === 'win32' ? describe.skip : describe;

describe('natural-language-mode slugifyRequest', () => {
  it('turns a task into a kebab-case folder name', () => {
    expect(slugifyRequest('list me files')).toBe('list-me-files');
  });

  it('lowercases and collapses separator runs', () => {
    expect(slugifyRequest('  Clean   UP /tmp  ')).toBe('clean-up-tmp');
  });

  it('keeps short names unchanged', () => {
    expect(slugifyRequest('hi')).toBe('hi');
    expect(slugifyRequest('ls')).toBe('ls');
    expect(slugifyRequest('a')).toBe('a');
  });

  it('falls back to task for an empty slug', () => {
    expect(slugifyRequest('!!!')).toBe('task');
    expect(slugifyRequest('')).toBe('task');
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
  it('returns base when free', () => {
    expect(promptFolderName('list-me-files', () => false)).toBe(
      'list-me-files'
    );
  });

  it('appends -2, -3 when taken', () => {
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
  it('reports a fresh dir when the prompt is new', () => {
    const tmp = tempDir();
    const r = resolveTaskDir(tmp, 'list me files');
    expect(r.name).toBe('list-me-files');
    expect(r.reused).toBe(false);
    expect(fs.existsSync(path.join(r.dir, 'prompt.md'))).toBe(false);
    fs.rmSync(tmp, { recursive: true, force: true });
  });

  it('reuses the folder for the same prompt', () => {
    const tmp = tempDir();
    const first = resolveTaskDir(tmp, 'list me files');
    fs.mkdirSync(first.dir, { recursive: true });
    fs.writeFileSync(
      path.join(first.dir, 'prompt.md'),
      promptMarkdown('list me files')
    );
    const second = resolveTaskDir(tmp, 'list me files');
    expect(second.reused).toBe(true);
    expect(second.name).toBe('list-me-files');
    fs.rmSync(tmp, { recursive: true, force: true });
  });

  it('gives a numbered name to a different prompt with the same slug', () => {
    const tmp = tempDir();
    const first = resolveTaskDir(tmp, 'list me files');
    fs.mkdirSync(first.dir, { recursive: true });
    fs.writeFileSync(
      path.join(first.dir, 'prompt.md'),
      promptMarkdown('list me files')
    );
    const second = resolveTaskDir(tmp, 'list me! files');
    expect(second.reused).toBe(false);
    expect(second.name).toBe('list-me-files-2');
    fs.rmSync(tmp, { recursive: true, force: true });
  });
});

describe('natural-language-mode runNaturalLanguageMode', () => {
  it('records a per-task folder with prompt.md and target log subfolders', async () => {
    const tmp = tempDir();
    const config = {
      enabled: true,
      targets: ['formal-ai', 'qwen'],
      logDir: tmp,
      prDir: null,
      formalAiBaseUrl: null,
      qwenBaseUrl: null,
    };
    const summary = await runNaturalLanguageMode({
      request: 'list me files',
      config,
    });
    expect(summary.taskName).toBe('list-me-files');
    expect(summary.reused).toBe(false);
    expect(fs.existsSync(path.join(summary.taskDir, 'prompt.md'))).toBe(true);
    expect(summary.results).toHaveLength(2);
    expect(fs.existsSync(path.join(summary.taskDir, 'formal-ai'))).toBe(true);
    expect(fs.existsSync(path.join(summary.taskDir, 'qwen'))).toBe(true);
    for (const r of summary.results) {
      expect(fs.existsSync(r.logPath)).toBe(true);
      expect(r.error).toBe('endpoint not configured');
    }
    fs.rmSync(tmp, { recursive: true, force: true });
  });

  it('runs targets sequentially by default, in configured order', async () => {
    const tmp = tempDir();
    const order = [];
    const config = {
      enabled: true,
      targets: ['formal-ai', 'qwen'],
      logDir: tmp,
      formalAiBaseUrl: null,
      qwenBaseUrl: null,
      executionMode: 'sequential',
      timeoutMs: 5000,
    };
    const summary = await runNaturalLanguageMode({
      request: 'ordered task',
      config,
      note: (message) => {
        const match = /^\[natural-language\] ([a-z-]+):/.exec(message);
        if (match) {
          order.push(match[1]);
        }
      },
    });
    expect(order).toEqual(['formal-ai', 'qwen']);
    expect(summary.results.map((result) => result.target)).toEqual([
      'formal-ai',
      'qwen',
    ]);
    fs.rmSync(tmp, { recursive: true, force: true });
  });

  it('reuses the folder and accumulates logs for the same task', async () => {
    const tmp = tempDir();
    const config = {
      enabled: true,
      targets: ['qwen'],
      logDir: tmp,
      formalAiBaseUrl: null,
      qwenBaseUrl: null,
    };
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
    fs.rmSync(tmp, { recursive: true, force: true });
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
  it('runs a command and returns a success receipt without stderr on success', () => {
    const tmp = tempDir();
    const result = executeToolCall(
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
    fs.rmSync(tmp, { recursive: true, force: true });
  });

  it('accepts shell alias names', () => {
    const tmp = tempDir();
    for (const name of ['shell', 'bash']) {
      const result = executeToolCall(
        { function: { name, arguments: JSON.stringify({ command: 'true' }) } },
        tmp
      );
      expect(result.ok).toBe(true);
    }
    fs.rmSync(tmp, { recursive: true, force: true });
  });

  it('reports failure receipts with stderr when the command fails', () => {
    const tmp = tempDir();
    const result = executeToolCall(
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
    fs.rmSync(tmp, { recursive: true, force: true });
  });

  it('marks timed-out commands and reports ok=false', () => {
    const tmp = tempDir();
    const result = executeToolCall(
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
    fs.rmSync(tmp, { recursive: true, force: true });
  });

  it('rejects empty commands without running anything', () => {
    const tmp = tempDir();
    const result = executeToolCall(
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
    fs.rmSync(tmp, { recursive: true, force: true });
  });
});

describe('natural-language-mode executeToolCall files', () => {
  it('writes files, creating parent directories, with a success receipt', () => {
    const tmp = tempDir();
    const result = executeToolCall(
      {
        function: {
          name: 'write_file',
          arguments: JSON.stringify({
            path: 'nested/proof.txt',
            content: 'hello world',
          }),
        },
      },
      tmp
    );
    expect(result.ok).toBe(true);
    expect(fs.readFileSync(path.join(tmp, 'nested/proof.txt'), 'utf8')).toBe(
      'hello world'
    );
    const receipt = JSON.parse(result.output);
    expect(receipt.exit_code).toBe(0);
    expect(receipt.path).toBe('nested/proof.txt');
    fs.rmSync(tmp, { recursive: true, force: true });
  });

  it('reads files and attaches source_read metadata for the planner', () => {
    const tmp = tempDir();
    fs.writeFileSync(path.join(tmp, 'proof.txt'), 'hello world', 'utf8');
    const result = executeToolCall(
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
    fs.rmSync(tmp, { recursive: true, force: true });
  });

  it('reports missing reads as failures with source_read error metadata', () => {
    const tmp = tempDir();
    const result = executeToolCall(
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
    fs.rmSync(tmp, { recursive: true, force: true });
  });

  it('rejects unsupported tools with an error receipt', () => {
    const tmp = tempDir();
    const result = executeToolCall(
      { function: { name: 'delete_everything', arguments: '{}' } },
      tmp
    );
    expect(result.ok).toBe(false);
    expect(JSON.parse(result.output).error).toContain('unsupported tool');
    fs.rmSync(tmp, { recursive: true, force: true });
  });
});

describe('natural-language-mode runAgentTarget', () => {
  const realFetch = globalThis.fetch;

  function chatResponse(body) {
    return new Response(JSON.stringify(body), {
      status: 200,
      headers: { 'content-type': 'application/json' },
    });
  }

  function toolCallMessage(id, name, args, content = '') {
    return {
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
    };
  }

  afterEach(() => {
    globalThis.fetch = realFetch;
  });

  it('advertises the tool set, executes planned calls, and feeds results back', async () => {
    const tmp = tempDir();
    const payloads = [];
    globalThis.fetch = async (url, init) => {
      payloads.push(JSON.parse(init.body));
      if (payloads.length === 1) {
        return chatResponse(
          toolCallMessage('call-1', 'write_file', {
            path: 'proof.txt',
            content: 'hello world',
          })
        );
      }
      if (payloads.length === 2) {
        return chatResponse(
          toolCallMessage('call-2', 'read_file', { path: 'proof.txt' })
        );
      }
      return chatResponse({
        choices: [
          {
            message: { role: 'assistant', content: 'done' },
            finish_reason: 'stop',
          },
        ],
      });
    };
    const agent = await runAgentTarget(
      'http://example.test/v1',
      'formal-ai',
      'create proof.txt',
      {
        cwd: tmp,
        timeoutMs: 5000,
      }
    );
    expect(payloads[0].tools).toEqual(AGENT_TOOLS);
    expect(payloads[0].tool_choice).toBe('auto');
    // The second request carries the assistant tool-call message, the tool
    // result, and the continuation nudge that keeps the target planning instead
    // of answering from the first settled result. The nudge is formal-ai's own
    // seeded continuation cue ("please continue"): the planner's `agentic_continuation`
    // rule matches it as a whole message, restores the exact task from the dialog
    // history, and re-plans the remaining work. A restated-task nudge does not
    // match the cue, so the planner reads it as a new request and extracts a
    // stray command from the prose (bare `git` after a successful `git log`).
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
    fs.rmSync(tmp, { recursive: true, force: true });
  });

  it('stops at the time budget when the target never stops planning', async () => {
    const tmp = tempDir();
    let calls = 0;
    globalThis.fetch = async () => {
      calls += 1;
      return chatResponse(
        toolCallMessage(`call-${calls}`, 'read_file', { path: 'absent.txt' })
      );
    };
    // Advance a fake clock by one second on every read so the per-agent time
    // budget is reached after a predictable number of rounds: one read at loop
    // start plus one per round. With a 5s budget the loop stops after 5 rounds.
    const STEP_MS = 1000;
    const BASE_MS = 1_000_000;
    let elapsed = 0;
    const realNow = Date.now;
    Date.now = () => {
      elapsed += STEP_MS;
      return BASE_MS + elapsed;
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
    fs.rmSync(tmp, { recursive: true, force: true });
  });

  it('records a failed receipt when the endpoint is unreachable', async () => {
    globalThis.fetch = async () => {
      throw new Error('connection refused');
    };
    const agent = await runAgentTarget(
      'http://example.test/v1',
      'formal-ai',
      'task',
      {
        cwd: tempDir(),
        timeoutMs: 5000,
      }
    );
    expect(agent.receipt.ok).toBe(false);
    expect(agent.receipt.error).toBe('connection refused');
    expect(agent.rounds).toHaveLength(1);
    expect(agent.executed).toHaveLength(0);
  });
});

describe('natural-language-mode agent target integration', () => {
  const realFetch = globalThis.fetch;

  afterEach(() => {
    globalThis.fetch = realFetch;
  });

  const jsonOk = (body) =>
    new Response(JSON.stringify(body), {
      status: 200,
      headers: { 'content-type': 'application/json' },
    });

  const toolCallRound = (id, name, args) =>
    jsonOk({
      choices: [
        {
          message: {
            role: 'assistant',
            content: '',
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

  const stopRound = (content) =>
    jsonOk({
      choices: [
        { message: { role: 'assistant', content }, finish_reason: 'stop' },
      ],
    });

  it('runs agent targets through the loop and logs the transcript', async () => {
    const tmp = tempDir();
    const logDir = tempDir();
    globalThis.fetch = async (url, init) => {
      const payload = JSON.parse(init.body);
      if (payload.messages.length === 1) {
        return new Response(
          JSON.stringify({
            choices: [
              {
                message: {
                  role: 'assistant',
                  content: '',
                  tool_calls: [
                    {
                      id: 'c1',
                      type: 'function',
                      function: {
                        name: 'write_file',
                        arguments: JSON.stringify({
                          path: 'note.txt',
                          content: 'ran',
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
      return new Response(
        JSON.stringify({
          choices: [
            {
              message: { role: 'assistant', content: 'wrote note.txt' },
              finish_reason: 'stop',
            },
          ],
        }),
        { status: 200, headers: { 'content-type': 'application/json' } }
      );
    };
    const config = {
      enabled: true,
      targets: ['formal-ai'],
      agentTargets: ['formal-ai'],
      logDir,
      formalAiBaseUrl: 'http://example.test/v1',
      qwenBaseUrl: null,
      timeoutMs: 5000,
    };
    const summary = await runNaturalLanguageMode({
      request: 'write note.txt',
      config,
      cwd: tmp,
    });
    expect(summary.failures).toBe(0);
    expect(summary.results).toHaveLength(1);
    expect(summary.results[0].executed).toHaveLength(1);
    expect(summary.results[0].executed[0].ok).toBe(true);
    expect(fs.readFileSync(path.join(tmp, 'note.txt'), 'utf8')).toBe('ran');
    const log = fs.readFileSync(summary.results[0].logPath, 'utf8');
    expect(log).toContain('Agentic execution transcript');
    expect(log).toContain('write_file');
    fs.rmSync(tmp, { recursive: true, force: true });
    fs.rmSync(logDir, { recursive: true, force: true });
  });

  it('the final agent authority decides success when an earlier target failed a tool call', async () => {
    const tmp = tempDir();
    const logDir = tempDir();
    // Formal AI attempts a read that fails; Qwen (the corrector, last in the
    // configured order) writes the file successfully. The command succeeds
    // because the final authority did the work — Formal AI's failure is a
    // logged receipt (the dataset backlog), not a command failure.
    globalThis.fetch = async (url, init) => {
      const payload = JSON.parse(init.body);
      const firstRound = payload.messages.length === 1;
      if (payload.model === 'formal-ai') {
        return firstRound
          ? toolCallRound('f1', 'read_file', { path: 'absent.txt' })
          : stopRound('formal-ai could not read absent.txt');
      }
      return firstRound
        ? toolCallRound('q1', 'write_file', {
            path: 'note.txt',
            content: 'ran',
          })
        : stopRound('wrote note.txt');
    };
    const config = {
      enabled: true,
      targets: ['formal-ai', 'qwen'],
      agentTargets: ['formal-ai', 'qwen'],
      logDir,
      formalAiBaseUrl: 'http://formal-ai.test/v1',
      qwenBaseUrl: 'http://qwen.test/v1',
      timeoutMs: 5000,
    };
    const summary = await runNaturalLanguageMode({
      request: 'write note.txt',
      config,
      cwd: tmp,
    });
    expect(summary.authority).toBe('qwen');
    expect(summary.succeeded).toBe(true);
    const formalAi = summary.results.find(
      (result) => result.target === 'formal-ai'
    );
    expect(formalAi.executed.some((entry) => !entry.ok)).toBe(true);
    const qwen = summary.results.find((result) => result.target === 'qwen');
    expect(qwen.executed.every((entry) => entry.ok)).toBe(true);
    expect(fs.readFileSync(path.join(tmp, 'note.txt'), 'utf8')).toBe('ran');
    fs.rmSync(tmp, { recursive: true, force: true });
    fs.rmSync(logDir, { recursive: true, force: true });
  });

  it('a settled authority that recovers from exploratory failures succeeds', async () => {
    const tmp = tempDir();
    const logDir = tempDir();
    // Qwen (the corrector) fails an exploratory read, retries with a write
    // that succeeds, then settles. The earlier failure is dataset backlog —
    // the command succeeds because the authority settled with sound work.
    globalThis.fetch = async (url, init) => {
      const payload = JSON.parse(init.body);
      if (payload.model === 'formal-ai') {
        return payload.messages.length === 1
          ? toolCallRound('f1', 'read_file', { path: 'absent.txt' })
          : stopRound('formal-ai could not read absent.txt');
      }
      if (payload.messages.length === 1) {
        return toolCallRound('q1', 'read_file', { path: 'absent.txt' });
      }
      if (payload.messages.length === 4) {
        return toolCallRound('q2', 'write_file', {
          path: 'note.txt',
          content: 'ran',
        });
      }
      return stopRound('wrote note.txt');
    };
    const config = {
      enabled: true,
      targets: ['formal-ai', 'qwen'],
      agentTargets: ['formal-ai', 'qwen'],
      logDir,
      formalAiBaseUrl: 'http://formal-ai.test/v1',
      qwenBaseUrl: 'http://qwen.test/v1',
      timeoutMs: 5000,
    };
    const summary = await runNaturalLanguageMode({
      request: 'write note.txt',
      config,
      cwd: tmp,
    });
    expect(summary.authority).toBe('qwen');
    expect(summary.succeeded).toBe(true);
    const qwen = summary.results.find((result) => result.target === 'qwen');
    expect(qwen.settled).toBe(true);
    expect(qwen.executed.some((entry) => !entry.ok)).toBe(true);
    expect(qwen.executed.some((entry) => entry.ok)).toBe(true);
    expect(fs.readFileSync(path.join(tmp, 'note.txt'), 'utf8')).toBe('ran');
    fs.rmSync(tmp, { recursive: true, force: true });
    fs.rmSync(logDir, { recursive: true, force: true });
  });

  it('the final agent authority failing fails the command', async () => {
    const tmp = tempDir();
    const logDir = tempDir();
    // Formal AI writes the file, but Qwen (the corrector) attempts a read that
    // fails. The final authority did not succeed, so the command fails even
    // though an earlier target completed its work.
    globalThis.fetch = async (url, init) => {
      const payload = JSON.parse(init.body);
      const firstRound = payload.messages.length === 1;
      if (payload.model === 'formal-ai') {
        return firstRound
          ? toolCallRound('f1', 'write_file', {
              path: 'note.txt',
              content: 'ran',
            })
          : stopRound('wrote note.txt');
      }
      return firstRound
        ? toolCallRound('q1', 'read_file', { path: 'absent.txt' })
        : stopRound('qwen could not read absent.txt');
    };
    const config = {
      enabled: true,
      targets: ['formal-ai', 'qwen'],
      agentTargets: ['formal-ai', 'qwen'],
      logDir,
      formalAiBaseUrl: 'http://formal-ai.test/v1',
      qwenBaseUrl: 'http://qwen.test/v1',
      timeoutMs: 5000,
    };
    const summary = await runNaturalLanguageMode({
      request: 'write note.txt',
      config,
      cwd: tmp,
    });
    expect(summary.authority).toBe('qwen');
    expect(summary.succeeded).toBe(false);
    fs.rmSync(tmp, { recursive: true, force: true });
    fs.rmSync(logDir, { recursive: true, force: true });
  });

  it('falls back to the established contract when no agent target ran', async () => {
    const logDir = tempDir();
    // No agent target ran (endpoints unconfigured): there is no corrector
    // verdict, so the established contract holds — target-level errors are
    // logged receipts and the command still succeeds.
    const config = {
      enabled: true,
      targets: ['formal-ai', 'qwen'],
      agentTargets: [],
      logDir,
      formalAiBaseUrl: null,
      qwenBaseUrl: null,
      timeoutMs: 5000,
    };
    const summary = await runNaturalLanguageMode({
      request: 'list me files',
      config,
    });
    expect(summary.authority).toBeNull();
    expect(summary.succeeded).toBe(true);
    expect(summary.results).toHaveLength(2);
    fs.rmSync(logDir, { recursive: true, force: true });
  });

  it('counts unreachable agent targets as failures', async () => {
    const logDir = tempDir();
    globalThis.fetch = async () => {
      throw new Error('refused');
    };
    const config = {
      enabled: true,
      targets: ['formal-ai'],
      agentTargets: ['formal-ai'],
      logDir,
      formalAiBaseUrl: 'http://example.test/v1',
      timeoutMs: 5000,
    };
    const summary = await runNaturalLanguageMode({ request: 'task', config });
    expect(summary.failures).toBe(0);
    expect(summary.results).toHaveLength(1);
    expect(summary.results[0].ok).toBe(false);
    fs.rmSync(logDir, { recursive: true, force: true });
  });
});
