/**
 * Wrapper tests for the agent-commander bun bridge
 * (js/src/bin/start-agent-bun): the wrapper must forward the model's
 * reasoning fields through the receipt envelope so the natural-language
 * capture records them in the per-target log, and it must keep the
 * request-side reasoning in the flattened prompt instead of stripping it.
 * The direct-HTTP path already records thinking; these tests prove the
 * wrapper path records it too.
 */
import { describe, it, expect, afterEach, beforeEach } from 'bun:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

import { runNaturalLanguageMode } from '../src/lib/natural-language-mode.js';

const WRAPPER = fileURLToPath(
  new URL('../src/bin/start-agent-bun', import.meta.url)
);

// The dispatcher execs the commander directly, which Windows cannot do for an
// extensionless shebang script; wrap it in the platform shim the repo uses for
// fake agents (natural-language-agent-commander.js) so the capture tests run
// on every platform.
const IS_WINDOWS = process.platform === 'win32';
function wrapperShim(dir) {
  const bin = path.join(
    dir,
    IS_WINDOWS ? 'start-agent-bun.cmd' : 'start-agent-bun'
  );
  fs.writeFileSync(
    bin,
    IS_WINDOWS
      ? `@echo off\r\n"${process.execPath}" "${WRAPPER}" %*\r\n`
      : `#!/bin/sh\nexec "${process.execPath}" "${WRAPPER}" "$@"\n`,
    { mode: 0o755 }
  );
  return bin;
}

const dirs = [];
function tempDir() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'nl wrap-'));
  dirs.push(dir);
  return dir;
}

// The agent CLI the wrapper execs: it prints one fixed stdout (JSON result,
// completion envelope or plain text) and, when NL_PROMPT_CAPTURE is set,
// copies the prompt file it received so the request side can be asserted.
function writeFakeAgent(dir, stdout) {
  const script = [
    "import fs from 'node:fs';",
    'const promptIndex = process.argv.indexOf("--prompt-file");',
    'if (promptIndex !== -1 && process.env.NL_PROMPT_CAPTURE) {',
    '  fs.writeFileSync(',
    '    process.env.NL_PROMPT_CAPTURE,',
    '    fs.readFileSync(process.argv[promptIndex + 1], "utf8")',
    '  );',
    '}',
    `console.log(${JSON.stringify(stdout)});`,
  ].join('\n');
  const agent = path.join(dir, 'fake-start-agent.mjs');
  fs.writeFileSync(agent, script, 'utf8');
  return agent;
}

// Run the wrapper under the current runtime with one OpenAI-shaped request on
// stdin, exactly as dispatchViaAgentCommander hands it over.
function runWrapper(dir, request, stdout) {
  const agent = writeFakeAgent(dir, stdout);
  const capture = path.join(dir, 'prompt.txt');
  const result = spawnSync(
    process.execPath,
    [WRAPPER, '--model', request.model ?? 'qwen', '--json'],
    {
      input: JSON.stringify(request),
      encoding: 'utf8',
      env: {
        ...process.env,
        START_NL_START_AGENT: agent,
        NL_PROMPT_CAPTURE: capture,
      },
    }
  );
  if (result.status !== 0) {
    throw new Error(`wrapper exited ${result.status}: ${result.stderr}`);
  }
  return {
    envelope: JSON.parse(result.stdout),
    prompt: fs.existsSync(capture) ? fs.readFileSync(capture, 'utf8') : '',
  };
}

describe('start-agent-bun wrapper reasoning forwarding', () => {
  it('forwards reasoning_content from a non-envelope agent result', () => {
    const dir = tempDir();
    const { envelope } = runWrapper(
      dir,
      {
        model: 'qwen',
        messages: [{ role: 'user', content: 'check the note' }],
      },
      JSON.stringify({
        result: 'done',
        reasoning_content: 'model thought it through',
      })
    );
    const message = envelope.choices[0].message;
    expect(message.role).toBe('assistant');
    expect(message.reasoning_content).toBe('model thought it through');
  });

  it('forwards reasoning and thinking_steps from a nested message result', () => {
    const dir = tempDir();
    const { envelope } = runWrapper(
      dir,
      {
        model: 'formal-ai',
        messages: [{ role: 'user', content: 'list files' }],
      },
      JSON.stringify({
        message: {
          role: 'assistant',
          content: 'done',
          reasoning: 'nested thought',
          thinking_steps: [{ step: 'dispatch_handler', detail: 'read_file' }],
        },
      })
    );
    const message = envelope.choices[0].message;
    expect(message.reasoning).toBe('nested thought');
    expect(message.thinking_steps).toEqual([
      { step: 'dispatch_handler', detail: 'read_file' },
    ]);
  });

  it('passes a native completion envelope through unchanged', () => {
    const dir = tempDir();
    const { envelope } = runWrapper(
      dir,
      {
        model: 'qwen',
        messages: [{ role: 'user', content: 'check the note' }],
      },
      JSON.stringify({
        choices: [
          {
            message: {
              role: 'assistant',
              content: 'done',
              reasoning_content: 'kept as-is',
            },
            finish_reason: 'stop',
          },
        ],
      })
    );
    expect(envelope.choices[0].message.reasoning_content).toBe('kept as-is');
  });

  it('keeps request-side reasoning in the flattened prompt', () => {
    const dir = tempDir();
    const { prompt } = runWrapper(
      dir,
      {
        model: 'qwen',
        messages: [
          { role: 'user', content: 'check the note' },
          {
            role: 'assistant',
            content: 'ok',
            reasoning_content: 'earlier thought',
          },
        ],
      },
      'plain answer'
    );
    // The thinking of the earlier assistant round survives the flattening.
    expect(prompt).toContain('earlier thought');
    expect(prompt).toContain('assistant: ok');
  });

  it('carries plain text output without inventing a thinking field', () => {
    const dir = tempDir();
    const { envelope } = runWrapper(
      dir,
      {
        model: 'qwen',
        messages: [{ role: 'user', content: 'check the note' }],
      },
      'plain answer'
    );
    const message = envelope.choices[0].message;
    expect(message.content).toBe('plain answer');
    expect(message.reasoning_content).toBeUndefined();
    expect(message.reasoning).toBeUndefined();
    expect(message.thinking).toBeUndefined();
    expect(message.thinking_steps).toBeUndefined();
  });
});

describe('wrapper thinking reaches the per-target log', () => {
  const savedAgent = process.env.START_NL_START_AGENT;
  beforeEach(() => {
    delete process.env.START_NL_START_AGENT;
  });
  afterEach(() => {
    if (savedAgent === undefined) {
      delete process.env.START_NL_START_AGENT;
    } else {
      process.env.START_NL_START_AGENT = savedAgent;
    }
  });

  it('records the wrapper-forwarded thinking in the per-target log', async () => {
    const tmp = tempDir();
    const logDir = tempDir();
    process.env.START_NL_START_AGENT = writeFakeAgent(
      tmp,
      JSON.stringify({
        choices: [
          {
            message: {
              role: 'assistant',
              content: 'qwen finished',
              reasoning_content: 'qwen thought deeply',
            },
            finish_reason: 'stop',
          },
        ],
      })
    );
    const summary = await runNaturalLanguageMode({
      request: 'double-check the note',
      config: {
        enabled: true,
        targets: ['qwen'],
        agentTargets: ['qwen'],
        logDir,
        qwenBaseUrl: 'http://qwen.test/v1',
        timeoutMs: 5000,
        agentCommander: wrapperShim(tmp),
      },
      cwd: tmp,
    });
    expect(summary.succeeded).toBe(true);
    const log = fs.readFileSync(summary.results[0].logPath, 'utf8');
    expect(log).toContain('qwen finished');
    // The reasoning the wrapper forwarded is recorded, never lost.
    expect(log).toContain('Round thinking: qwen thought deeply');
  });

  it('records no thinking section when the agent output carries none', async () => {
    const tmp = tempDir();
    const logDir = tempDir();
    process.env.START_NL_START_AGENT = writeFakeAgent(tmp, 'plain answer');
    const summary = await runNaturalLanguageMode({
      request: 'answer plainly',
      config: {
        enabled: true,
        targets: ['qwen'],
        agentTargets: ['qwen'],
        logDir,
        qwenBaseUrl: 'http://qwen.test/v1',
        timeoutMs: 5000,
        agentCommander: wrapperShim(tmp),
      },
      cwd: tmp,
    });
    const log = fs.readFileSync(summary.results[0].logPath, 'utf8');
    expect(log).toContain('plain answer');
    expect(log).not.toContain('Round thinking:');
    expect(log).not.toContain('=== Thinking ===');
  });
});
