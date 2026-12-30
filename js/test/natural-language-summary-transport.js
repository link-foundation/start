/**
 * Summarization transport tests (issue #284): the summarization path uses
 * agent-commander by default instead of direct HTTP. These tests pin the
 * default dispatch through the CLI, the direct-HTTP fallback when
 * agent-commander is unavailable, the explicit `summaryTransport: 'http'`
 * opt-in, and the config key defaults.
 */

import { describe, it, expect, afterEach } from 'bun:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import {
  DEFAULT_SUMMARY_TRANSPORT,
  loadNaturalLanguageConfig,
} from '../src/lib/natural-language-config.js';
import {
  FIRST_SUMMARY_END_MARKER,
  SECOND_SUMMARY_BEGIN_MARKER,
  runSummarizationChain,
  summaryTransportFor,
} from '../src/lib/natural-language-summary.js';
import { createRenderers } from '../src/lib/natural-language-console.js';

function tempDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'nl-summary-transport-'));
}

function cleanup(dir) {
  fs.rmSync(dir, { recursive: true, force: true });
}

// An isolated empty config home so tests never read the real ~/.config.
function isolatedEnv(extra) {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'nl-summary-tr-cfg-'));
  return { tmp, env: { XDG_CONFIG_HOME: tmp, ...extra } };
}

describe('natural-language-summary config keys summaryTransport', () => {
  it('defaults the summary transport to agent-commander, never direct HTTP', () => {
    const { tmp, env } = isolatedEnv();
    const cfg = loadNaturalLanguageConfig(env);
    expect(DEFAULT_SUMMARY_TRANSPORT).toBe('agent-commander');
    expect(cfg.summaryTransport).toBe(DEFAULT_SUMMARY_TRANSPORT);
    cleanup(tmp);
  });

  it('reads the summary transport from env and falls back on invalid values', () => {
    const { tmp, env } = isolatedEnv({ START_NL_SUMMARY_TRANSPORT: 'http' });
    expect(loadNaturalLanguageConfig(env).summaryTransport).toBe('http');
    cleanup(tmp);
    const bad = isolatedEnv({ START_NL_SUMMARY_TRANSPORT: 'carrier-pigeon' });
    expect(loadNaturalLanguageConfig(bad.env).summaryTransport).toBe(
      DEFAULT_SUMMARY_TRANSPORT
    );
    cleanup(bad.tmp);
  });
});

describe('natural-language-summary summaryTransportFor', () => {
  it('defaults to agent-commander and never to direct HTTP', () => {
    expect(summaryTransportFor()).toBe('agent-commander');
    expect(summaryTransportFor({})).toBe('agent-commander');
    expect(summaryTransportFor({ summaryTransport: 'agent-commander' })).toBe(
      'agent-commander'
    );
    expect(summaryTransportFor({ summaryTransport: 'http' })).toBe('http');
    expect(summaryTransportFor({ summaryTransport: 'carrier-pigeon' })).toBe(
      'agent-commander'
    );
  });
});

describe('natural-language-summary agent-commander default dispatch', () => {
  const realFetch = globalThis.fetch;

  afterEach(() => {
    globalThis.fetch = realFetch;
  });

  const jsonResponse = (body) =>
    new Response(JSON.stringify(body), {
      status: 200,
      headers: { 'content-type': 'application/json' },
    });
  const summaryResponse = (content) =>
    jsonResponse({
      choices: [
        {
          message: {
            role: 'assistant',
            content: `summary of ${content.length} characters`,
          },
          finish_reason: 'stop',
        },
      ],
    });

  // Windows cannot execute an extensionless #!/bin/sh script, so the fake CLI
  // is a Bun script plus a thin per-platform shim that execs it with the
  // current runtime.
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

  // A fake start-agent CLI on the stdin protocol: each invocation appends its
  // chat-completions payload to the capture file and answers with a
  // length-derived summary.
  function fakeSummaryAgent(capture) {
    return [
      "import fs from 'node:fs';",
      'const payload = JSON.parse(fs.readFileSync(0, "utf8"));',
      `fs.appendFileSync(${JSON.stringify(capture)}, JSON.stringify(payload) + "\\n");`,
      'const content = payload.messages.at(-1).content;',
      'console.log(',
      '  JSON.stringify({',
      '    choices: [',
      '      { message: { role: "assistant", content: "summary of " + content.length + " characters" } },',
      '    ],',
      '  })',
      ');',
    ].join('\n');
  }

  it('dispatches both summarizer steps through agent-commander by default', async () => {
    const tmp = tempDir();
    const capture = path.join(tmp, 'capture.jsonl');
    const bin = writeFakeAgent(tmp, 'start-agent', fakeSummaryAgent(capture));
    // Any HTTP post is a failure here: the default path never touches fetch.
    globalThis.fetch = async () => {
      throw new Error('unexpected HTTP fallback');
    };
    const results = [
      {
        target: 'formal-ai',
        ok: true,
        logPath: '/tmp/formal.log',
        text: 'small answer',
        executed: [],
      },
    ];
    const notes = [];
    await runSummarizationChain({
      config: {
        formalAiBaseUrl: 'http://formal.test/v1',
        qwenBaseUrl: 'http://qwen.test/v1',
        timeoutMs: 5000,
      },
      agentCommander: bin,
      request: 'small task',
      results,
      rejected: [],
      taskDir: tmp,
      stamp: 'test',
      renderer: createRenderers({}),
      note: (line) => notes.push(line),
    });
    // One dispatch per summarizer step, formal-ai first then qwen, each with
    // its model and messages: the CLI owns the connection by default.
    const payloads = fs
      .readFileSync(capture, 'utf8')
      .trim()
      .split('\n')
      .map((line) => JSON.parse(line));
    expect(payloads.map((payload) => payload.model)).toEqual([
      'formal-ai',
      'qwen',
    ]);
    // The layer boundary markers ride on the dispatched content either way.
    expect(payloads[0].messages.at(-1).content).toContain(
      FIRST_SUMMARY_END_MARKER
    );
    expect(payloads[1].messages.at(-1).content).toContain(
      SECOND_SUMMARY_BEGIN_MARKER
    );
    // The CLI response text lands in the printed summary and the run record.
    expect(notes.some((line) => line.startsWith('summary of'))).toBe(true);
    const record = fs.readFileSync(
      path.join(tmp, 'test.run-record.txt'),
      'utf8'
    );
    expect(record).toContain('qwen summarization response:\nsummary of ');
    // The exchange log still records the dispatched request and response.
    const formalLog = fs.readFileSync(
      path.join(tmp, 'test.formal-ai-summary.log'),
      'utf8'
    );
    expect(formalLog).toContain('--- formal-ai request ---');
    expect(formalLog).toContain('result: status 0');
    cleanup(tmp);
  });

  it('falls back to direct HTTP when agent-commander is unavailable', async () => {
    const tmp = tempDir();
    const requests = [];
    globalThis.fetch = async (url, init) => {
      requests.push(JSON.parse(init.body));
      return summaryResponse(JSON.parse(init.body).messages.at(-1).content);
    };
    const notes = [];
    await runSummarizationChain({
      config: {
        formalAiBaseUrl: 'http://formal.test/v1',
        qwenBaseUrl: 'http://qwen.test/v1',
        timeoutMs: 5000,
      },
      agentCommander: { available: false, bin: null, source: 'none', hint: '' },
      request: 'small task',
      results: [
        {
          target: 'formal-ai',
          ok: true,
          logPath: '/tmp/formal.log',
          text: 'small answer',
          executed: [],
        },
      ],
      rejected: [],
      taskDir: tmp,
      stamp: 'test',
      renderer: createRenderers({}),
      note: (line) => notes.push(line),
    });
    // With no commander, both steps post directly: HTTP stays available as
    // the fallback, and the summary still prints.
    expect(requests.map((request) => request.model)).toEqual([
      'formal-ai',
      'qwen',
    ]);
    expect(notes.some((line) => line.startsWith('summary of'))).toBe(true);
    cleanup(tmp);
  });

  it('posts directly when summaryTransport http is configured, even with agent-commander available', async () => {
    const tmp = tempDir();
    const capture = path.join(tmp, 'capture.jsonl');
    const bin = writeFakeAgent(tmp, 'start-agent', fakeSummaryAgent(capture));
    globalThis.fetch = async (url, init) =>
      summaryResponse(JSON.parse(init.body).messages.at(-1).content);
    await runSummarizationChain({
      config: {
        formalAiBaseUrl: 'http://formal.test/v1',
        qwenBaseUrl: 'http://qwen.test/v1',
        timeoutMs: 5000,
        summaryTransport: 'http',
      },
      agentCommander: bin,
      request: 'small task',
      results: [
        {
          target: 'formal-ai',
          ok: true,
          logPath: '/tmp/formal.log',
          text: 'small answer',
          executed: [],
        },
      ],
      rejected: [],
      taskDir: tmp,
      stamp: 'test',
      renderer: createRenderers({}),
      note: () => {},
    });
    // The explicit opt-in never launches the CLI: direct HTTP stays available.
    expect(fs.existsSync(capture)).toBe(false);
    cleanup(tmp);
  });
});
