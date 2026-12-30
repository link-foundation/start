import { describe, it, expect, afterEach } from 'bun:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import {
  DEFAULT_SUMMARY_INPUT_BUDGET,
  DEFAULT_SUMMARY_PARTS,
  configFilePath,
  loadNaturalLanguageConfig,
} from '../src/lib/natural-language-config.js';
import {
  SUMMARY_INSTRUCTION,
  boundaryPositions,
  buildRunRecord,
  createStreamLog,
  failureStatusLine,
  planSummaryParts,
  runSummarizationChain,
  sanitizeSummaryText,
  splitIntoParts,
  summarizeContent,
} from '../src/lib/natural-language-summary.js';
import { createRenderers } from '../src/lib/natural-language-console.js';

function tempDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'nl-summary-'));
}

function cleanup(dir) {
  fs.rmSync(dir, { recursive: true, force: true });
}

// An isolated empty config home so tests never read the real ~/.config.
function isolatedEnv(extra) {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'nl-summary-cfg-'));
  return { tmp, env: { XDG_CONFIG_HOME: tmp, ...extra } };
}

describe('natural-language-summary splitIntoParts whole-message boundaries', () => {
  it('splits at whole section headings, never mid-content', () => {
    const content =
      '### one\nalpha text\n### two\nbeta text\n### three\ngamma text\n';
    const parts = splitIntoParts(content, 2);
    expect(parts.length).toBeGreaterThanOrEqual(2);
    // No content is broken in the middle: the parts concatenate back exactly.
    expect(parts.join('')).toBe(content);
    // Every part after the first opens at a whole message boundary.
    for (const part of parts.slice(1)) {
      expect(part.startsWith('### ')).toBe(true);
    }
  });

  it('splits at whole command lines when there are no headings', () => {
    const content = '$ cmd-one\nout one\n$ cmd-two\nout two\n';
    const parts = splitIntoParts(content, 2);
    expect(parts.length).toBeGreaterThanOrEqual(2);
    expect(parts.join('')).toBe(content);
    for (const part of parts.slice(1)) {
      expect(part.startsWith('$ ')).toBe(true);
    }
  });

  it('never lands a split inside a line, however parts are chosen', () => {
    const content = '### a\nline one\nline two\n$ run\noutput\n### b\nmore\n';
    for (const partCount of [2, 3, 4, 8]) {
      const parts = splitIntoParts(content, partCount);
      expect(parts.join('')).toBe(content);
      let offset = 0;
      for (const part of parts) {
        // Every split lands at a line start: the preceding character is a
        // newline and the part is non-empty.
        if (offset > 0) {
          expect(content[offset - 1]).toBe('\n');
          expect(part.length).toBeGreaterThan(0);
        }
        offset += part.length;
      }
    }
  });

  it('falls back to whitespace and then character offsets', () => {
    // No message/command boundary: whitespace keeps the split whole-word.
    const words = 'alpha beta gamma delta epsilon';
    const parts = splitIntoParts(words, 2);
    expect(parts.join('')).toBe(words);
    expect(parts.length).toBe(2);
    // One unbroken token: even character offsets still split exactly.
    const token = 'x'.repeat(20);
    const hard = splitIntoParts(token, 4);
    expect(hard.join('')).toBe(token);
    expect(hard).toHaveLength(4);
  });

  it('boundaryPositions reports heading and command line starts', () => {
    const content = '### one\nbody\n$ cmd\nbody\n';
    // '### one\n' is 8 characters, 'body\n' 5: '$ cmd' opens at offset 13.
    expect(boundaryPositions(content)).toEqual([13]);
  });
});

describe('natural-language-summary planSummaryParts escalation', () => {
  it('one part when the content fits the budget', () => {
    expect(planSummaryParts(100, { summaryInputBudget: 100 })).toBe(1);
    expect(planSummaryParts(99, { summaryInputBudget: 100 })).toBe(1);
  });

  it('two parts by default over the budget', () => {
    expect(planSummaryParts(101, { summaryInputBudget: 100 })).toBe(2);
    expect(planSummaryParts(400, { summaryInputBudget: 100 })).toBe(2);
  });

  it('escalates to 4 and 8 parts when the content is even larger', () => {
    expect(planSummaryParts(401, { summaryInputBudget: 100 })).toBe(4);
    expect(planSummaryParts(800, { summaryInputBudget: 100 })).toBe(4);
    expect(planSummaryParts(801, { summaryInputBudget: 100 })).toBe(8);
  });

  it('scales from the configured base part count', () => {
    const config = { summaryInputBudget: 100, summaryParts: 3 };
    expect(planSummaryParts(101, config)).toBe(3);
    expect(planSummaryParts(401, config)).toBe(6);
    expect(planSummaryParts(801, config)).toBe(12);
  });
});

describe('natural-language-summary summarizeContent recursion', () => {
  // A scripted summarizer: records every request and returns a stable,
  // length-derived summary so the recursion is fully traceable.
  function scriptedSummarizer() {
    const requests = [];
    const summarize = async (content) => {
      requests.push(content);
      return { ok: true, text: `#${content.length}`, error: null };
    };
    return { requests, summarize };
  }

  it('stops a non-shrinking reduction without sending oversized input', async () => {
    const requests = [];
    const result = await summarizeContent('abcdefgh', {
      config: { summaryInputBudget: 4 },
      summarize(text) {
        requests.push(text);
        return { ok: true, text };
      },
    });
    expect(requests).toEqual(['abcd', 'efgh']);
    expect(result.ok).toBe(false);
    expect(result.error).toContain('budget');
  });

  it('limits the number of splits to nonempty pieces', () => {
    expect(splitIntoParts('abc', 100)).toEqual(['a', 'b', 'c']);
  });

  it('summarizes in one pass when the content fits the budget', async () => {
    const { requests, summarize } = scriptedSummarizer();
    const result = await summarizeContent('short content', {
      summarize,
      config: { summaryInputBudget: 100 },
    });
    expect(requests).toEqual(['short content']);
    expect(result).toEqual({ ok: true, text: '#13', error: null });
  });

  it('splits over-budget content, recurses into parts, and joins summaries', async () => {
    const { requests, summarize } = scriptedSummarizer();
    const content = '### aa\n### bb\n### cc\n### dd';
    const result = await summarizeContent(content, {
      summarize,
      config: { summaryInputBudget: 10 },
    });
    // The oversized content is never sent as one request: it splits at whole
    // message boundaries first, and every request stays within budget.
    expect(requests[0]).toBe('### aa\n');
    expect(requests).not.toContain(content);
    for (const request of requests) {
      expect(request.length).toBeLessThanOrEqual(10);
    }
    // The part summaries are joined with a blank line and summarized together.
    expect(requests).toContain('#7\n\n#7');
    // The final summary is the result of the joined reduce step.
    expect(result.ok).toBe(true);
    expect(result.text).toBe('#6');
  });

  it('splits a part further when the part is still too large', async () => {
    const { requests, summarize } = scriptedSummarizer();
    // Four heading-delimited 8-char parts, each still over the 4-char budget.
    const content = '### a\nb\n### c\nd\n### e\nf\n### g\nh\n';
    const result = await summarizeContent(content, {
      summarize,
      config: { summaryInputBudget: 4 },
    });
    // The 4-part escalation splits the content and every part is split again,
    // so the request count exceeds the base two-part map step.
    expect(requests.length).toBeGreaterThan(4);
    expect(result.ok).toBe(true);
    // No content is broken in the middle: every heading-shaped request is a
    // whole slice of the original content starting at a heading line.
    for (const request of requests.filter((entry) => entry.startsWith('###'))) {
      expect(content.includes(request)).toBe(true);
    }
  });

  it('tolerates failed parts and fails only when every part fails', async () => {
    const failing = async () => ({ ok: false, text: '', error: 'boom' });
    const result = await summarizeContent('### aa\n### bb\n### cc', {
      summarize: failing,
      config: { summaryInputBudget: 4 },
    });
    expect(result.ok).toBe(false);
    expect(result.error).toBe('boom');

    // A mix: the failing content is skipped, the survivors are joined.
    const mixed = async (content) =>
      content.includes('bb')
        ? { ok: false, text: '', error: 'boom' }
        : { ok: true, text: `#${content.length}`, error: null };
    const ok = await summarizeContent('### aa\n### bb\n### cc', {
      summarize: mixed,
      config: { summaryInputBudget: 4 },
    });
    expect(ok.ok).toBe(true);
  });
});

describe('natural-language-summary config keys', () => {
  it('defaults keep every request under the agent context window', () => {
    expect(DEFAULT_SUMMARY_INPUT_BUDGET).toBe(12000);
    expect(DEFAULT_SUMMARY_PARTS).toBe(2);
    const { tmp, env } = isolatedEnv();
    const cfg = loadNaturalLanguageConfig(env);
    expect(cfg.summaryInputBudget).toBe(DEFAULT_SUMMARY_INPUT_BUDGET);
    expect(cfg.summaryParts).toBe(DEFAULT_SUMMARY_PARTS);
    cleanup(tmp);
  });

  it('reads the budget and part count from env', () => {
    const { tmp, env } = isolatedEnv({
      START_NL_SUMMARY_INPUT_BUDGET: '500',
      START_NL_SUMMARY_PARTS: '4',
    });
    const cfg = loadNaturalLanguageConfig(env);
    expect(cfg.summaryInputBudget).toBe(500);
    expect(cfg.summaryParts).toBe(4);
    cleanup(tmp);
  });

  it('reads the budget and part count from the config file', () => {
    const { tmp, env } = isolatedEnv();
    fs.mkdirSync(path.dirname(configFilePath(env, 'json')), {
      recursive: true,
    });
    fs.writeFileSync(
      configFilePath(env, 'json'),
      JSON.stringify({ summaryInputBudget: 2000, summaryParts: 3 })
    );
    const cfg = loadNaturalLanguageConfig(env);
    expect(cfg.summaryInputBudget).toBe(2000);
    expect(cfg.summaryParts).toBe(3);
    cleanup(tmp);
  });

  it('env wins over the config file and invalid values fall back', () => {
    const { tmp, env } = isolatedEnv({
      START_NL_SUMMARY_INPUT_BUDGET: '500',
      START_NL_SUMMARY_PARTS: 'not-a-number',
    });
    fs.mkdirSync(path.dirname(configFilePath(env, 'json')), {
      recursive: true,
    });
    fs.writeFileSync(
      configFilePath(env, 'json'),
      JSON.stringify({ summaryInputBudget: 2000, summaryParts: 3 })
    );
    const cfg = loadNaturalLanguageConfig(env);
    // Env wins for the valid value; the invalid env value falls back to the
    // config file.
    expect(cfg.summaryInputBudget).toBe(500);
    expect(cfg.summaryParts).toBe(3);
    cleanup(tmp);
    // With no config file, an invalid env value falls back to the built-in
    // default.
    const bare = isolatedEnv({ START_NL_SUMMARY_PARTS: 'not-a-number' });
    expect(loadNaturalLanguageConfig(bare.env).summaryParts).toBe(
      DEFAULT_SUMMARY_PARTS
    );
    cleanup(bare.tmp);
  });
});

describe('natural-language-summary buildRunRecord qwen response', () => {
  it('records the qwen summarization response text when given', () => {
    const record = buildRunRecord([], [], {
      request: 'the task',
      qwenSummaryText: 'the final summary',
    });
    expect(record).toContain('qwen summarization response:\nthe final summary');
    // The existing recorded fields are unchanged.
    expect(record).toContain('task prompt:\nthe task');
  });

  it('omits the response section when no qwen summary text is given', () => {
    const record = buildRunRecord([], [], { request: 'the task' });
    expect(record).not.toContain('qwen summarization response:');
    expect(record).toContain('task prompt:\nthe task');
  });
});

describe('natural-language-summary chain integration', () => {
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

  it('ends the output with a spine-free "Full log: <path>" footer', async () => {
    const tmp = tempDir();
    const results = [
      {
        target: 'formal-ai',
        ok: true,
        logPath: '/tmp/formal.log',
        text: 'small result',
        executed: [{ name: 'read_file', ok: true }],
      },
    ];
    globalThis.fetch = async () => summaryResponse('small result');
    const notes = [];
    await runSummarizationChain({
      config: {
        formalAiBaseUrl: 'http://formal.test/v1',
        qwenBaseUrl: 'http://qwen.test/v1',
        timeoutMs: 5000,
        summaryTransport: 'http',
      },
      request: 'task',
      results,
      rejected: [],
      taskDir: tmp,
      logDir: path.join(tmp, 'logs'),
      datasetTaskDir: path.join(tmp, 'dataset-logs'),
      stamp: 'test',
      renderer: createRenderers({}),
      note: (line) => notes.push(line),
    });

    const lastLine = notes.at(-1);
    const penultimate = notes.at(-2);
    // The final line reads exactly `Full log:` followed by the recording
    // folder (the dataset task folder when a prDir is configured), with no
    // timeline spine prefix.
    expect(lastLine).toBe(`Full log: ${path.join(tmp, 'dataset-logs')}`);
    expect(lastLine.startsWith('│')).toBe(false);
    expect(lastLine.includes('│')).toBe(false);
    // An empty line separates the footer from the summary content above it.
    expect(penultimate).toBe('');
    cleanup(tmp);
  });

  it('map-reduces large content on both the formal-ai and qwen steps', async () => {
    const tmp = tempDir();
    const big = `word `.repeat(200);
    const results = [
      {
        target: 'formal-ai',
        ok: true,
        logPath: '/tmp/formal.log',
        text: big,
        executed: [{ name: 'read_file', ok: true }],
      },
    ];
    const formalRequests = [];
    const qwenRequests = [];
    globalThis.fetch = async (url, init) => {
      const payload = JSON.parse(init.body);
      const content = payload.messages.at(-1).content;
      if (String(url).includes('formal')) {
        formalRequests.push(content);
      } else {
        qwenRequests.push(content);
      }
      return summaryResponse(content);
    };
    const notes = [];
    await runSummarizationChain({
      config: {
        formalAiBaseUrl: 'http://formal.test/v1',
        qwenBaseUrl: 'http://qwen.test/v1',
        timeoutMs: 5000,
        summaryInputBudget: 200,
        summaryParts: 2,
        summaryTransport: 'http',
      },
      request: 'big task',
      results,
      rejected: [],
      taskDir: tmp,
      stamp: 'test',
      renderer: createRenderers({}),
      note: (line) => notes.push(line),
    });
    // The oversized record never goes out as one request: formal-ai ran the
    // map step (several requests), and no request anywhere carries the whole
    // oversized output — the reduce step summarized the joined part summaries.
    expect(formalRequests.length).toBeGreaterThan(1);
    for (const content of [...formalRequests, ...qwenRequests]) {
      expect(content.includes(big)).toBe(false);
    }
    // The final summary prints as plain text.
    expect(notes.some((line) => line.startsWith('summary of'))).toBe(true);
    // The run record carries the qwen summarization response text: the
    // summary of the last (reduce) qwen request, recorded on the
    // map-reduce path as well as the direct path.
    const record = fs.readFileSync(
      path.join(tmp, 'test.run-record.txt'),
      'utf8'
    );
    expect(record).toContain(
      `qwen summarization response:\nsummary of ${qwenRequests.at(-1).length} characters`
    );
    cleanup(tmp);
  });

  it('gives each summarizing agent its own log of prompts and responses', async () => {
    const tmp = tempDir();
    const results = [
      {
        target: 'formal-ai',
        ok: true,
        logPath: '/tmp/formal.log',
        text: 'small answer',
        executed: [],
      },
    ];
    globalThis.fetch = async (url, init) => {
      const payload = JSON.parse(init.body);
      return summaryResponse(payload.messages.at(-1).content);
    };
    await runSummarizationChain({
      config: {
        formalAiBaseUrl: 'http://formal.test/v1',
        qwenBaseUrl: 'http://qwen.test/v1',
        timeoutMs: 5000,
        summaryTransport: 'http',
      },
      request: 'small task',
      results,
      rejected: [],
      taskDir: tmp,
      stamp: 'test',
      renderer: createRenderers({}),
      note: () => {},
    });
    // Each summarizer writes its own log file inside the task directory,
    // mirroring how the task agent logs are written: the formal-ai log holds
    // only its own prompts and responses, and so does the qwen log.
    const formalLog = fs.readFileSync(
      path.join(tmp, 'test.formal-ai-summary.log'),
      'utf8'
    );
    const qwenLog = fs.readFileSync(
      path.join(tmp, 'test.qwen-summary.log'),
      'utf8'
    );
    expect(formalLog).toContain('--- formal-ai request ---');
    expect(formalLog).toContain('result: status 200');
    expect(formalLog).toContain('response:');
    expect(formalLog).not.toContain('qwen');
    expect(qwenLog).toContain('--- qwen request ---');
    expect(qwenLog).toContain('result: status 200');
    expect(qwenLog).toContain('response:');
    // The qwen log carries its own summarization response text, and each log
    // carries the prompt it sent as the user message.
    expect(qwenLog).toMatch(/"role":"user"/);
    expect(formalLog).toMatch(/"role":"user"/);
    cleanup(tmp);
  });

  it('records the qwen summarization response in the run record (direct path)', async () => {
    const tmp = tempDir();
    const results = [
      {
        target: 'formal-ai',
        ok: true,
        logPath: '/tmp/formal.log',
        text: 'small answer',
        executed: [],
      },
      {
        target: 'qwen',
        ok: true,
        logPath: '/tmp/qwen.log',
        text: 'small answer',
        executed: [],
      },
    ];
    const qwenRequests = [];
    globalThis.fetch = async (url, init) => {
      const payload = JSON.parse(init.body);
      const content = payload.messages.at(-1).content;
      if (!String(url).includes('formal')) {
        qwenRequests.push(content);
      }
      return summaryResponse(content);
    };
    await runSummarizationChain({
      config: {
        formalAiBaseUrl: 'http://formal.test/v1',
        qwenBaseUrl: 'http://qwen.test/v1',
        timeoutMs: 5000,
        summaryTransport: 'http',
      },
      request: 'small task',
      results,
      rejected: [],
      taskDir: tmp,
      stamp: 'test',
      renderer: createRenderers({}),
      note: () => {},
    });
    // Within the default budget, the qwen step runs as one direct pass: one
    // request, and its response text lands in the run record.
    expect(qwenRequests).toHaveLength(1);
    const record = fs.readFileSync(
      path.join(tmp, 'test.run-record.txt'),
      'utf8'
    );
    const expected = `summary of ${qwenRequests[0].length} characters`;
    expect(record).toContain(`qwen summarization response:\n${expected}`);
    // The existing recorded fields are unchanged.
    expect(record).toContain('task prompt:\nsmall task');
    expect(record).toContain('summarization prompt sent to formal-ai:');
    expect(record).toContain('summarization prompt sent to qwen:');
    cleanup(tmp);
  });

  it('records and renders the failure status line exactly once on a failed run', async () => {
    const tmp = tempDir();
    const results = [
      {
        target: 'formal-ai',
        ok: true,
        logPath: '/tmp/formal.log',
        text: 'small answer',
        executed: [],
      },
      {
        target: 'qwen',
        ok: false,
        logPath: '/tmp/qwen.log',
        text: '',
        error: 'boom',
        executed: [],
      },
    ];
    globalThis.fetch = async (url, init) => {
      const payload = JSON.parse(init.body);
      return summaryResponse(payload.messages.at(-1).content);
    };
    const notes = [];
    await runSummarizationChain({
      config: {
        formalAiBaseUrl: 'http://formal.test/v1',
        qwenBaseUrl: 'http://qwen.test/v1',
        timeoutMs: 5000,
        summaryTransport: 'http',
      },
      request: 'small task',
      results,
      rejected: [{ target: 'extra', failure: 'rejected receipt' }],
      taskDir: tmp,
      stamp: 'test',
      renderer: createRenderers({}),
      note: (line) => notes.push(line),
    });
    // The recorded summary deterministically carries the status line naming
    // every target that did not complete, exactly once, so the failed run is
    // never reported as fully confirmed.
    const statusLine = 'Run failed: qwen, extra did not complete';
    const record = fs.readFileSync(
      path.join(tmp, 'test.run-record.txt'),
      'utf8'
    );
    expect(record).toContain(`qwen summarization response:\n${statusLine}\n`);
    expect(record.split('Run failed')).toHaveLength(2);
    // The rendered summary leads with the same status line, exactly once.
    expect(notes[0]).toBe(statusLine);
    expect(notes.filter((line) => line.startsWith('Run failed'))).toHaveLength(
      1
    );
    // The footer still closes the output.
    expect(notes.at(-1)).toMatch(/^Full log: /);
    cleanup(tmp);
  });

  it('sanitizes spine bars and code fences from the stored summary text', async () => {
    const tmp = tempDir();
    const results = [
      {
        target: 'formal-ai',
        ok: true,
        logPath: '/tmp/formal.log',
        text: 'small answer',
        executed: [],
      },
    ];
    const dirty = '│ summary line\n```js\nconst x = 1;\n```\nplain detail';
    globalThis.fetch = async () =>
      jsonResponse({
        choices: [
          {
            message: { role: 'assistant', content: dirty },
            finish_reason: 'stop',
          },
        ],
      });
    const notes = [];
    await runSummarizationChain({
      config: {
        formalAiBaseUrl: 'http://formal.test/v1',
        qwenBaseUrl: 'http://qwen.test/v1',
        timeoutMs: 5000,
        summaryTransport: 'http',
      },
      request: 'small task',
      results,
      rejected: [],
      taskDir: tmp,
      stamp: 'test',
      renderer: createRenderers({}),
      note: (line) => notes.push(line),
    });
    // The deterministic sanitizer strips bars and fences before the summary is
    // stored: the recorded response section holds only plain text.
    const record = fs.readFileSync(
      path.join(tmp, 'test.run-record.txt'),
      'utf8'
    );
    const section = record.split('qwen summarization response:\n')[1];
    expect(section.includes('│')).toBe(false);
    expect(section.includes('```')).toBe(false);
    expect(section).toContain('plain detail');
    // And before it is rendered: no rendered line carries a bar or a fence.
    expect(notes.some((line) => line.includes('plain detail'))).toBe(true);
    for (const line of notes) {
      expect(line.includes('│')).toBe(false);
      expect(line.includes('```')).toBe(false);
    }
    cleanup(tmp);
  });
});

it('releases owned recordings on an interrupted summary and keeps borrowed logs usable', async () => {
  const dir = tempDir();
  const transcript = createStreamLog(path.join(dir, 'input.log'));
  const opens = new Set();
  const open = fs.openSync;
  const close = fs.closeSync;
  try {
    fs.openSync = (file, ...options) => {
      const fd = open(file, ...options);
      if (String(file).startsWith(dir)) {
        opens.add(fd);
      }
      return fd;
    };
    fs.closeSync = (fd) => {
      opens.delete(fd);
      return close(fd);
    };
    const summary = {
      taskDir: dir,
      results: [],
      rejected: [],
      config: {},
      request: 'list files',
      note: () => {
        throw new Error('interrupted');
      },
    };
    await expect(
      runSummarizationChain({ ...summary, stamp: 'owned', cliOutput: 'hello' })
    ).rejects.toThrow('interrupted');
    expect(opens.size).toBe(0);
    await expect(
      runSummarizationChain({
        ...summary,
        stamp: 'borrowed',
        cliOutput: transcript,
      })
    ).rejects.toThrow('interrupted');
    expect(opens.size).toBe(0);
    transcript.writeLine('still writable');
    expect(() => createStreamLog(transcript.path)).toThrow();
  } finally {
    fs.openSync = open;
    fs.closeSync = close;
    transcript.close();
    cleanup(dir);
  }
});

describe('natural-language-summary SUMMARY_INSTRUCTION plain-text summary', () => {
  it('forbids timeline spine bar characters and code fences in the summary', () => {
    expect(SUMMARY_INSTRUCTION).toContain('plain text');
    expect(SUMMARY_INSTRUCTION).toContain(
      'no timeline spine bar characters (│)'
    );
    expect(SUMMARY_INSTRUCTION).toContain('no code fences');
  });

  it('keeps full reproduction and noise-summarizing, demands concise key detail', () => {
    expect(SUMMARY_INSTRUCTION).toContain(
      'the summary reproduces that content completely'
    );
    expect(SUMMARY_INSTRUCTION).toContain(
      'Summarize away the executed commands and tool noise'
    );
    expect(SUMMARY_INSTRUCTION).toContain(
      'the task, the outcome, the verdicts, the key findings'
    );
    expect(SUMMARY_INSTRUCTION).toContain('short and concise');
    expect(SUMMARY_INSTRUCTION).toContain('Keep the result short');
  });
});

describe('natural-language-summary sanitizeSummaryText plain-text enforcement', () => {
  it('strips timeline spine bar characters and code fence markers', () => {
    const text = '│ plain line\n```js\nconst x = 1;\n```\n│ another line\n';
    const clean = sanitizeSummaryText(text);
    expect(clean.includes('│')).toBe(false);
    expect(clean.includes('```')).toBe(false);
    // Only the fence marker lines are stripped; the fenced content remains as
    // plain text.
    expect(clean).toContain('plain line');
    expect(clean).toContain('const x = 1;');
    expect(clean).toContain('another line');
  });

  it('leaves clean plain text unchanged and trims the edges', () => {
    expect(sanitizeSummaryText('plain summary text')).toBe(
      'plain summary text'
    );
    expect(sanitizeSummaryText('\n  plain text  \n')).toBe('plain text');
  });

  it('is deterministic and tolerates empty input', () => {
    expect(sanitizeSummaryText('')).toBe('');
    expect(sanitizeSummaryText(null)).toBe('');
    const text = '│ a\n```\nb\n```\n│ c\n';
    expect(sanitizeSummaryText(text)).toBe(sanitizeSummaryText(text));
  });
});

describe('natural-language-summary failureStatusLine deterministic status', () => {
  it('is empty when every target completed ok', () => {
    expect(failureStatusLine([{ target: 'formal-ai', ok: true }], [])).toBe('');
    expect(failureStatusLine([], [])).toBe('');
  });

  it('names the target when an agent verdict is failed', () => {
    const line = failureStatusLine(
      [
        { target: 'formal-ai', ok: true },
        { target: 'qwen', ok: false },
      ],
      []
    );
    expect(line).toBe('Run failed: qwen did not complete');
  });

  it('names the target when an agent receipt is not ok (rejected)', () => {
    expect(failureStatusLine([], [{ target: 'qwen', failure: 'boom' }])).toBe(
      'Run failed: qwen did not complete'
    );
  });

  it('names every target that did not complete, exactly once', () => {
    const line = failureStatusLine(
      [
        { target: 'formal-ai', ok: false },
        { target: 'qwen', ok: true },
      ],
      [{ target: 'formal-ai', failure: 'rejected receipt' }]
    );
    expect(line).toBe('Run failed: formal-ai did not complete');
    expect(line.split('formal-ai')).toHaveLength(2);
  });

  it('lists multiple failed targets in one short line', () => {
    const line = failureStatusLine(
      [
        { target: 'formal-ai', ok: false },
        { target: 'qwen', ok: false },
      ],
      []
    );
    expect(line).toBe('Run failed: formal-ai, qwen did not complete');
    expect(line.split('\n')).toHaveLength(1);
  });
});
