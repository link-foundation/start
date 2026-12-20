import { describe, it, expect, afterEach } from 'bun:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import {
  AGENT_COMMANDER_PACKAGE,
  dispatchAgentRound,
  dispatchViaAgentCommander,
  effectiveContextBudget,
  modelTokenCeiling,
  opencodeConfigPath,
  readOpenCodeModelLimits,
  resolveAgentCommander,
} from '../src/lib/natural-language-agent-commander.js';
import { runAgentTarget } from '../src/lib/natural-language-mode.js';

function tempDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'nl-cmdr-'));
}

function cleanup(dir) {
  fs.rmSync(dir, { recursive: true, force: true });
}

// The opencode global config shape: providers, each declaring its models and
// limits. qwen declares context 172032, input 147456, output 49152.
const openCodeConfig = {
  provider: {
    'llama-cpp': {
      models: {
        qwen: { limit: { context: 172032, input: 147456, output: 49152 } },
      },
    },
  },
};

function writeConfig(dir, parsed) {
  const file = path.join(dir, 'opencode.json');
  fs.writeFileSync(file, JSON.stringify(parsed), 'utf8');
  return file;
}

// spawnSync() on Windows cannot execute an extensionless #!/bin/sh script, so
// the fake CLI is a Bun script plus a thin per-platform shim that execs it with
// the current runtime. The script body is the single source of truth and runs
// unchanged on every platform.
const IS_WINDOWS = process.platform === 'win32';
const RUNTIME = process.execPath;

function writeFakeAgent(dir, name, scriptBody) {
  const impl = path.join(dir, `${name}.mjs`);
  fs.writeFileSync(impl, scriptBody, 'utf8');
  const bin = path.join(dir, IS_WINDOWS ? `${name}.cmd` : name);
  fs.writeFileSync(
    bin,
    IS_WINDOWS
      ? `@echo off\r\n"${RUNTIME}" "${impl}" %*\r\n`
      : `#!/bin/sh\nexec "${RUNTIME}" "${impl}" "$@"\n`,
    { mode: 0o755 }
  );
  return bin;
}

// A fake start-agent CLI: each invocation appends its stdin payload to the
// capture file. With fail it writes to stderr and exits non-zero instead.
function fakeCommander(dir, { fail = false } = {}) {
  const capture = path.join(dir, 'capture.jsonl');
  const script = fail
    ? ["process.stderr.write('boom\\n');", 'process.exit(3);'].join('\n')
    : [
        "import fs from 'node:fs';",
        'const payload = fs.readFileSync(0, "utf8");',
        'if (process.env.NL_CAPTURE)',
        '  fs.appendFileSync(process.env.NL_CAPTURE, payload + "\\n");',
      ].join('\n');
  const bin = writeFakeAgent(dir, 'start-agent', script);
  return { bin, capture };
}

describe('natural-language-agent-commander availability', () => {
  it('reports unavailability with the install hint when nothing is installed', () => {
    const resolved = resolveAgentCommander({ PATH: '', env: {} });
    const viaEnv = resolveAgentCommander({ PATH: '' });
    expect(resolved.available).toBe(false);
    expect(viaEnv.available).toBe(false);
    expect(resolved.hint).toContain(AGENT_COMMANDER_PACKAGE);
    expect(resolved.hint).toContain('start-agent');
  });

  it('finds the configured override when it is executable', () => {
    const tmp = tempDir();
    const bin = path.join(tmp, 'my-agent');
    fs.writeFileSync(bin, '#!/bin/sh\nexit 0\n', { mode: 0o755 });
    const resolved = resolveAgentCommander(bin);
    expect(resolved.available).toBe(true);
    expect(resolved.source).toBe('config');
    expect(resolved.bin).toBe(bin);
    cleanup(tmp);
  });

  it('finds start-agent on PATH', () => {
    const tmp = tempDir();
    const bin = path.join(tmp, 'start-agent');
    fs.writeFileSync(bin, '#!/bin/sh\nexit 0\n', { mode: 0o755 });
    const resolved = resolveAgentCommander({ PATH: tmp });
    expect(resolved.available).toBe(true);
    expect(resolved.source).toBe('cli');
    cleanup(tmp);
  });

  it('reports a missing configured override as unavailable', () => {
    const resolved = resolveAgentCommander(path.join(tempDir(), 'absent'));
    expect(resolved.available).toBe(false);
    expect(resolved.source).toBe('config-missing');
  });
});

describe('natural-language-agent-commander opencode config limits', () => {
  it('reads qwen limits from the opencode global config', () => {
    const tmp = tempDir();
    const file = writeConfig(tmp, openCodeConfig);
    expect(readOpenCodeModelLimits(file)).toEqual({
      qwen: { context: 172032, input: 147456, output: 49152 },
    });
    expect(opencodeConfigPath({ HOME: tmp })).toContain('.config');
    expect(opencodeConfigPath({ START_NL_OPENCODE_CONFIG: file })).toBe(file);
    cleanup(tmp);
  });

  it('contributes nothing for a missing or malformed config', () => {
    expect(
      readOpenCodeModelLimits(path.join(tempDir(), 'absent.json'))
    ).toEqual({});
    const tmp = tempDir();
    const file = path.join(tmp, 'opencode.json');
    fs.writeFileSync(file, 'not json', 'utf8');
    expect(readOpenCodeModelLimits(file)).toEqual({});
    cleanup(tmp);
  });

  it('caps qwen at its declared token ceiling and leaves formal-ai uncapped', () => {
    const limits = { qwen: { context: 172032, input: 147456, output: 49152 } };
    expect(modelTokenCeiling('qwen', limits)).toBe(122880);
    expect(modelTokenCeiling('formal-ai', limits)).toBeNull();
    // The configured budget is tightened to the ceiling for qwen ...
    expect(effectiveContextBudget('qwen', 240000, limits)).toBe(122880);
    // ... and never loosened: a tighter configured budget still wins.
    expect(effectiveContextBudget('qwen', 5000, limits)).toBe(5000);
    // formal-ai keeps essentially unlimited context.
    expect(effectiveContextBudget('formal-ai', 240000, limits)).toBe(240000);
  });
});

describe('natural-language-agent-commander agent loop integration', () => {
  afterEach(() => {
    delete process.env.NL_CAPTURE;
    delete process.env.NL_COUNT;
    delete process.env.NL_REPLY_TOOL;
    delete process.env.NL_REPLY_STOP;
  });

  // A fake start-agent CLI for the agent loop: it captures every payload and
  // replays a scripted round (a tool call, then the final answer) by counting
  // invocations. The reply files hold the JSON so no escaping is involved.
  function loopCommander(dir, toolBody, stopBody) {
    const capture = path.join(dir, 'capture.jsonl');
    const count = path.join(dir, 'count');
    fs.writeFileSync(path.join(dir, 'reply-tool.json'), toolBody, 'utf8');
    fs.writeFileSync(path.join(dir, 'reply-stop.json'), stopBody, 'utf8');
    const script = [
      "import fs from 'node:fs';",
      'const payload = fs.readFileSync(0, "utf8");',
      'if (process.env.NL_CAPTURE)',
      '  fs.appendFileSync(process.env.NL_CAPTURE, payload + "\\n");',
      'let n = 0;',
      'try { n = parseInt(fs.readFileSync(process.env.NL_COUNT, "utf8").trim(), 10) || 0; } catch {}',
      'fs.writeFileSync(process.env.NL_COUNT, String(n + 1));',
      'const reply = n >= 1 ? process.env.NL_REPLY_STOP : process.env.NL_REPLY_TOOL;',
      'process.stdout.write(fs.readFileSync(reply, "utf8"));',
    ].join('\n');
    const bin = writeFakeAgent(dir, 'start-agent', script);
    process.env.NL_CAPTURE = capture;
    process.env.NL_COUNT = count;
    process.env.NL_REPLY_TOOL = path.join(dir, 'reply-tool.json');
    process.env.NL_REPLY_STOP = path.join(dir, 'reply-stop.json');
    return { bin, capture };
  }

  const toolRoundBody = JSON.stringify({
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
                name: 'read_file',
                arguments: JSON.stringify({ path: 'big.txt' }),
              },
            },
          ],
        },
        finish_reason: 'tool_calls',
      },
    ],
  });
  const stopBody = JSON.stringify({
    choices: [
      {
        message: { role: 'assistant', content: 'read it' },
        finish_reason: 'stop',
      },
    ],
  });

  it('keeps qwen rounds inside the connected model context window', async () => {
    const tmp = tempDir();
    const { bin, capture } = loopCommander(tmp, toolRoundBody, stopBody);
    // A tool result larger than the qwen ceiling: the request must be
    // compacted or dropped to fit the declared window.
    fs.writeFileSync(path.join(tmp, 'big.txt'), 'x'.repeat(200000), 'utf8');
    const agent = await runAgentTarget(
      'http://q.test/v1',
      'qwen',
      'read every file',
      {
        cwd: tmp,
        timeoutMs: 10000,
        agentCommander: { available: true, bin },
        modelLimits: {
          qwen: { context: 172032, input: 147456, output: 49152 },
        },
        contextBudget: 500000,
      }
    );
    expect(agent.settled).toBe(true);
    const payloads = fs
      .readFileSync(capture, 'utf8')
      .trim()
      .split('\n')
      .map((line) => JSON.parse(line));
    expect(payloads).toHaveLength(2);
    // The configured budget (500000) is tightened to the opencode ceiling
    // (122880), so the last round's request stays inside the window: the
    // oversized tool result is clamped rather than overflowing the model.
    const last = JSON.stringify(payloads.at(-1).messages);
    expect(last.length).toBeLessThanOrEqual(122880);
    expect(last).toContain('read every file');
    expect(last).toContain('[clamped to the context window]');
    cleanup(tmp);
  });
});

describe('natural-language-agent-commander dispatch', () => {
  afterEach(() => {
    delete process.env.NL_CAPTURE;
  });

  it('routes a round through the CLI and returns its receipt', () => {
    const tmp = tempDir();
    const { bin, capture } = fakeCommander(tmp);
    process.env.NL_CAPTURE = capture;
    const receipt = dispatchViaAgentCommander(
      { available: true, bin },
      'qwen',
      [{ role: 'user', content: 'task' }],
      { timeoutMs: 10000 }
    );
    expect(receipt.ok).toBe(true);
    expect(receipt.error).toBeNull();
    const payload = JSON.parse(fs.readFileSync(capture, 'utf8').trim());
    expect(payload.model).toBe('qwen');
    expect(payload.messages).toEqual([{ role: 'user', content: 'task' }]);
    cleanup(tmp);
  });

  it('reports failure receipts for a failing CLI', () => {
    const tmp = tempDir();
    const { bin } = fakeCommander(tmp, { fail: true });
    const receipt = dispatchViaAgentCommander(
      { available: true, bin },
      'qwen',
      []
    );
    expect(receipt.ok).toBe(false);
    expect(receipt.status).toBe(3);
    expect(receipt.error).toContain('boom');
    cleanup(tmp);
  });

  it('uses the direct HTTP path only as the fallback', async () => {
    const calls = [];
    const postMessages = async (...args) => {
      calls.push(args);
      return { ok: true, status: 200, body: '{}', error: null };
    };
    // Unavailable: the direct path serves the round.
    const unavailable = await dispatchAgentRound(
      { available: false },
      postMessages,
      'http://q.test/v1',
      'qwen',
      [{ role: 'user', content: 'task' }]
    );
    expect(unavailable.ok).toBe(true);
    expect(calls).toHaveLength(1);
    // Available and healthy: the CLI serves it, the direct path is untouched.
    const tmp = tempDir();
    const { bin } = fakeCommander(tmp);
    const viaCli = await dispatchAgentRound(
      { available: true, bin },
      postMessages,
      'http://q.test/v1',
      'qwen',
      []
    );
    expect(viaCli.ok).toBe(true);
    expect(calls).toHaveLength(1);
    // Available but the dispatch fails: the direct path takes over.
    const broken = await dispatchAgentRound(
      { available: true, bin: path.join(tmp, 'absent') },
      postMessages,
      'http://q.test/v1',
      'qwen',
      []
    );
    expect(broken.ok).toBe(true);
    expect(calls).toHaveLength(2);
    cleanup(tmp);
  });
});
