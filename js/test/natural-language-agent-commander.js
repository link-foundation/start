import { describe, it, expect, afterEach, beforeEach } from 'bun:test';
import fs from 'node:fs';
import os from 'node:os';
import { setTimeout as delay } from 'node:timers/promises';
import path from 'node:path';

import {
  AGENT_COMMANDER_PACKAGE,
  dispatchAgentRound,
  completedTools,
  dispatchViaAgentCommander,
  effectiveContextBudget,
  modelTokenCeiling,
  opencodeConfigPath,
  piModelCeiling,
  readOpenCodeModelLimits,
  readPiModelLimits,
  resolveAgentCommander,
} from '../src/lib/natural-language-agent-commander.js';
import { runAgentTarget } from '../src/lib/natural-language-mode.js';

const originalFetch = globalThis.fetch;
beforeEach(() => {
  globalThis.fetch = async () => {
    throw new Error('unexpected HTTP fallback');
  };
});
const dirs = [];
afterEach(() => {
  globalThis.fetch = originalFetch;
  for (const dir of dirs.splice(0)) {
    cleanup(dir);
  }
});
function tempDir() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'nl cmdr-'));
  dirs.push(dir);
  return dir;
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

// Windows cannot execute an extensionless #!/bin/sh script, so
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
        "console.log(JSON.stringify({choices:[{message:{content:'done'}}]}));",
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

// The pi model definitions shape: providers, each declaring its models with
// contextWindow / maxTokens. formal-ai declares 131072 / 8192, qwen 172032 /
// 49152 (the live ~/.pi/agent/models.json values).
const piModels = {
  providers: {
    'formal-ai': {
      models: [{ id: 'formal-ai', contextWindow: 131072, maxTokens: 8192 }],
    },
    qwen: {
      models: [
        {
          id: 'qwen4-35b-a3b-gsq-rco-iq3_xxs',
          contextWindow: 172032,
          maxTokens: 49152,
        },
      ],
    },
  },
};

describe('natural-language-agent-commander pi model limits', () => {
  it('reads pi limits from the pi model definitions', () => {
    const tmp = tempDir();
    const file = path.join(tmp, 'models.json');
    fs.writeFileSync(file, JSON.stringify(piModels), 'utf8');
    expect(readPiModelLimits(file)).toEqual({
      'formal-ai': { context: 131072, input: 131072, output: 8192 },
      qwen: { context: 172032, input: 172032, output: 49152 },
      'qwen4-35b-a3b-gsq-rco-iq3_xxs': {
        context: 172032,
        input: 172032,
        output: 49152,
      },
    });
    cleanup(tmp);
  });

  it('contributes nothing for a missing or malformed pi models file', () => {
    expect(readPiModelLimits(path.join(tempDir(), 'absent.json'))).toEqual({});
    const tmp = tempDir();
    const file = path.join(tmp, 'models.json');
    fs.writeFileSync(file, 'not json', 'utf8');
    expect(readPiModelLimits(file)).toEqual({});
    cleanup(tmp);
  });

  it('caps the pi target at its pattern ceiling and falls back conservatively', () => {
    const limits = {
      'formal-ai': { context: 131072, input: 131072, output: 8192 },
      qwen: { context: 172032, input: 172032, output: 49152 },
    };
    // The thinking suffix is stripped before the lookup.
    expect(piModelCeiling('formal-ai/formal-ai:high', limits)).toBe(122880);
    expect(
      piModelCeiling('qwen/qwen4-35b-a3b-gsq-rco-iq3_xxs:high', limits)
    ).toBe(122880);
    // Unknown provider: the conservative ceiling of every pi model.
    expect(piModelCeiling('unknown:low', limits)).toBe(81920);
    // No pattern or no limits: uncapped.
    expect(piModelCeiling(null, limits)).toBeNull();
    expect(piModelCeiling('formal-ai/formal-ai:high', {})).toBeNull();
    // The pi budget is tightened to the pattern ceiling ...
    expect(
      effectiveContextBudget(
        'pi',
        240000,
        {},
        limits,
        'formal-ai/formal-ai:high'
      )
    ).toBe(122880);
    // ... and never loosened: a tighter configured budget still wins.
    expect(
      effectiveContextBudget('pi', 5000, {}, limits, 'formal-ai/formal-ai:high')
    ).toBe(5000);
    // An opencode target ignores the pi limits entirely.
    expect(
      effectiveContextBudget(
        'qwen',
        240000,
        {},
        limits,
        'formal-ai/formal-ai:high'
      )
    ).toBe(240000);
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

  it('routes a round through the CLI and returns its receipt', async () => {
    const tmp = tempDir();
    const { bin, capture } = fakeCommander(tmp);
    process.env.NL_CAPTURE = capture;
    const receipt = await dispatchViaAgentCommander(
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

  it('dispatches the pi target through the pi tool with its model pattern', async () => {
    const tmp = tempDir();
    const capture = path.join(tmp, 'args.json');
    const bin = writeFakeAgent(
      tmp,
      'start-agent',
      [
        "import fs from 'node:fs';",
        'fs.writeFileSync(process.env.NL_ARGS, JSON.stringify(process.argv.slice(2)));',
        "console.log(JSON.stringify({success:true,status:'settled',choices:[{message:{content:'done'}}]}));",
      ].join('\n')
    );
    const receipt = await dispatchViaAgentCommander(
      { available: true, bin, source: 'cli' },
      'pi',
      [{ role: 'user', content: 'task' }],
      {
        timeoutMs: 10000,
        agentCommanderProtocol: 'native',
        agentModel: 'formal-ai/formal-ai:high',
        env: { NL_ARGS: capture },
      }
    );
    expect(receipt.ok).toBe(true);
    const args = JSON.parse(fs.readFileSync(capture, 'utf8'));
    expect(args.slice(0, 4)).toEqual([
      '--tool',
      'pi',
      '--model',
      'formal-ai/formal-ai:high',
    ]);
    cleanup(tmp);
  });

  it('dispatches the pi target with its model pattern on the stdin protocol', async () => {
    const tmp = tempDir();
    const { bin, capture } = fakeCommander(tmp);
    process.env.NL_CAPTURE = capture;
    const receipt = await dispatchViaAgentCommander(
      { available: true, bin },
      'pi',
      [{ role: 'user', content: 'task' }],
      { timeoutMs: 10000, agentModel: 'formal-ai/formal-ai:high' }
    );
    expect(receipt.ok).toBe(true);
    const payload = JSON.parse(fs.readFileSync(capture, 'utf8').trim());
    expect(payload.model).toBe('formal-ai/formal-ai:high');
    expect(payload.messages).toEqual([{ role: 'user', content: 'task' }]);
    cleanup(tmp);
  });

  it('reports failure receipts for a failing CLI', async () => {
    const tmp = tempDir();
    const { bin } = fakeCommander(tmp, { fail: true });
    const receipt = await dispatchViaAgentCommander(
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

describe('owned agent dispatch', () => {
  it('never credits an unidentifiable or missing native tool result', () => {
    for (const results of [null, {}, [null], [{ status: 'completed' }]]) {
      const lookup = completedTools(JSON.stringify({ tool_results: results }));
      expect(lookup(undefined).ok).toBe(false);
      expect(lookup('missing').ok).toBe(false);
    }
  });

  it('runs native CLI on PATH, reclaims prompt files and never replays completed calls', async () => {
    const tmp = tempDir();
    const capture = path.join(tmp, 'native.json');
    const bin = writeFakeAgent(
      tmp,
      'start-agent',
      `
      import fs from 'node:fs';
      const args = process.argv.slice(2);
      const file = args[args.indexOf('--prompt-file') + 1];
      const input = fs.readFileSync(file, 'utf8');
      fs.writeFileSync(process.env.CAPTURE, JSON.stringify({file,input,args,mode:process.env.START_NL_MODE}));
      console.log(JSON.stringify({success:true,status:'settled',choices:[{message:{
        content:'done',tool_calls:[{id:'c1',function:{name:'write_file', arguments:'{}'}}]
      }}],tool_results:[{tool_call_id:'c1',status:'completed',output:'saved'}]}));
    `
    );
    const agentCommander = resolveAgentCommander({ PATH: tmp });
    expect(agentCommander.bin).toBe(bin);
    const agent = await runAgentTarget(
      'https://example.invalid',
      'qwen',
      'inspect & report',
      {
        agentCommander,
        cwd: tmp,
        systemPrompt: 'guide',
        env: { CAPTURE: capture, START_NL_MODE: '1' },
        maxRounds: 1,
      }
    );
    expect(agent.settled).toBe(true);
    expect(agent.executed).toHaveLength(1);
    expect(agent.rounds[0].toolResults[0].output).toBe('saved');
    expect(agent.progress.okCalls).toBe(1);
    expect(agent.progress.speech).toBe('done');
    const { file, input, args, mode } = JSON.parse(
      fs.readFileSync(capture, 'utf8')
    );
    expect(input).toBe('guide\n\ninspect & report');
    expect(mode).toBe('0');
    expect(args.slice(0, 4)).toEqual(['--tool', 'opencode', '--model', 'qwen']);
    expect(args).toContain('--result-json');
    expect(args).toContain('--close-timeout-ms');
    expect(fs.existsSync(file)).toBe(false);
    const explicit = await dispatchViaAgentCommander(
      resolveAgentCommander(bin),
      'qwen',
      [],
      {
        env: { CAPTURE: capture },
        agentCommanderProtocol: 'native',
        agentCleanup: false,
      }
    );
    expect(explicit.ok).toBe(true);
    expect(JSON.parse(fs.readFileSync(capture, 'utf8')).args).not.toContain(
      '--close-timeout-ms'
    );
  });

  it('rejects a native no-work result even on process success', async () => {
    const bin = writeFakeAgent(
      tempDir(),
      'start-agent',
      'console.log(JSON.stringify({success:false,status:"no_work"}));'
    );
    const receipt = await dispatchViaAgentCommander({ bin }, 'qwen', [], {
      agentCommanderProtocol: 'native',
    });
    expect(receipt.ok).toBe(false);
    expect(receipt.error).toContain('did not settle');
  });

  it('bounds both output streams, including verbose diagnostics', async () => {
    const dir = tempDir();
    const bin = writeFakeAgent(
      dir,
      'start-agent',
      'process.stderr.write("x".repeat(1024));process.stdout.write("x".repeat(1024));'
    );
    const verbose = process.env.START_NL_VERBOSE;
    const log = process.env.START_NL_VERBOSE_LOG;
    const trace = path.join(dir, 'trace');
    try {
      process.env.START_NL_VERBOSE = '1';
      process.env.START_NL_VERBOSE_LOG = trace;
      const receipt = await dispatchViaAgentCommander({ bin }, 'qwen', [], {
        agentMaxOutputBytes: 1536,
      });
      expect(receipt.ok).toBe(false);
      expect(receipt.error).toContain('output too large');
      expect(receipt.body.length).toBeLessThanOrEqual(1536);
      expect(fs.readFileSync(trace, 'utf8')).toContain('dispatch:end');
    } finally {
      if (verbose === undefined) {
        delete process.env.START_NL_VERBOSE;
      } else {
        process.env.START_NL_VERBOSE = verbose;
      }
      if (log === undefined) {
        delete process.env.START_NL_VERBOSE_LOG;
      } else {
        process.env.START_NL_VERBOSE_LOG = log;
      }
    }
  });

  it('times out a stubborn CLI without retaining signal handlers', async () => {
    const bin = writeFakeAgent(
      tempDir(),
      'start-agent',
      'process.on("SIGTERM",()=>{});setTimeout(()=>{},3000);'
    );
    const before = process.listenerCount('SIGTERM');
    const receipt = await dispatchAgentRound(
      { available: true, bin },
      () => {
        throw new Error('must not retry timeout');
      },
      '',
      'qwen',
      [],
      { timeoutMs: 150 }
    );
    expect(receipt.ok).toBe(false);
    expect(receipt.error).toContain('timed out');
    expect(process.listenerCount('SIGTERM')).toBe(before);
  });

  it('does not retry cancelled work through HTTP', async () => {
    const bin = writeFakeAgent(
      tempDir(),
      'start-agent',
      'setTimeout(()=>{},3000);'
    );
    const controller = new globalThis.AbortController();
    let subscriptions = 0;
    const signal = {
      get aborted() {
        return controller.signal.aborted;
      },
      addEventListener(...args) {
        subscriptions++;
        controller.signal.addEventListener(...args);
      },
      removeEventListener(...args) {
        subscriptions--;
        controller.signal.removeEventListener(...args);
      },
    };
    const pending = dispatchAgentRound(
      { available: true, bin },
      () => {
        throw new Error('unexpected retry');
      },
      '',
      'qwen',
      [],
      { signal }
    );
    controller.abort();
    expect((await pending).ok).toBe(false);
    expect(subscriptions).toBe(0);
  });

  for (const cleanupEnabled of [true, false]) {
    it(`respects ownership of background children with cleanup=${cleanupEnabled}`, async () => {
      const tmp = tempDir();
      const marker = path.join(tmp, 'alive');
      const child = path.join(tmp, 'child.mjs');
      fs.writeFileSync(
        child,
        `
        import fs from 'node:fs';
        fs.writeFileSync('ready','');
        setTimeout(()=>fs.writeFileSync('alive',''),450);
      `
      );
      const bin = writeFakeAgent(
        tmp,
        'start-agent',
        `
        import fs from 'node:fs';
        import {spawn} from 'node:child_process';
        import {setTimeout as wait} from 'node:timers/promises';
        // On Windows libuv kills attached children when this fixture exits.
        // Detach from libuv's job so only the launcher's outer job controls
        // worker lifetime. On POSIX keep the launcher's process group.
        const child = spawn(process.execPath, ['child.mjs'], {
          stdio: 'ignore',
          detached: process.platform === 'win32',
        });
        child.unref();
        for(let i=0;i<100 && !fs.existsSync('ready');i++) await wait(10);
        if(!fs.existsSync('ready')) process.exit(3);
        console.log(JSON.stringify({choices:[{message:{content:'done'}}]}));
      `
      );
      const receipt = await dispatchViaAgentCommander({ bin }, 'qwen', [], {
        cwd: tmp,
        ...(cleanupEnabled ? {} : { agentCleanup: false }),
      });
      expect(receipt.ok).toBe(true);
      await delay(650);
      expect(fs.existsSync(marker)).toBe(!cleanupEnabled);
    });
  }
});
