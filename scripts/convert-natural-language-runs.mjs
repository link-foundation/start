#!/usr/bin/env bun
// Persist only closed-vocabulary evidence. Never copy model text, arguments,
// paths, URLs, prompts, log names, or executable commands into a fixture.
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { stripVTControlCharacters } from 'node:util';
import { fileURLToPath, pathToFileURL } from 'node:url';

const maxBytes = 16 * 1024 * 1024;

function intent(text) {
  if (/\bcount\b/i.test(text)) {
    return 'list';
  }
  if (/\bgit\b|\bcommits?\b/i.test(text)) {
    return 'git';
  }
  if (/\b(create|write|edit|replace)\b/i.test(text)) {
    return 'write';
  }
  if (/\b(list|find)\b/i.test(text)) {
    return 'list';
  }
  if (/\b(read|contents|print|show)\b/i.test(text)) {
    return 'read';
  }
  return 'other';
}

function failure(detail) {
  if (/timed out|timeout/i.test(detail)) {
    return 'timeout';
  }
  if (/ECONNREFUSED/i.test(detail)) {
    return 'refused';
  }
  return 'error';
}

// Source of truth for historical expectations is the recorded verdict.
// The replay uses the runtime’s independent agentVerdict implementation.
function timeline(text) {
  const lines = stripVTControlCharacters(text).split(/\r?\n/);
  const sessions = [];
  let calls = [];
  let inTool = false;
  const opened = new Set();
  for (const [i, line] of lines.entries()) {
    if (/^(?:│ +)?\$ /.test(line)) {
      inTool = true;
    }
    if (inTool && /^(?:│ +)?[✓✗](?: |$)/.test(line)) {
      calls.push(line.includes('✓'));
      inTool = false;
    }
    const footer = /^(?:│ |└─ [✓✗] )agent +(formal-ai|qwen)$/.exec(line);
    if (
      footer &&
      /^│ (?:endpoint|error) +/.test(lines[i + 1]) &&
      !/ +failed(?: — |$)/.test(lines[i + 1])
    ) {
      opened.add(footer[1]);
      continue;
    }
    const verdict =
      /^(?:│ | {3})(?:error|verdict) +(succeeded|failed|no progress)(?: — (.*))?$/.exec(
        lines[i + 1]
      );
    if (!footer || !verdict) {
      continue;
    }
    opened.delete(footer[1]);
    const [, expected, detail = ''] = verdict;
    let response = 'answer';
    if (expected === 'no progress') {
      response = 'empty';
    } else if (
      expected === 'failed' &&
      !/^(no tool calls|all \d+ tool call)/.test(detail)
    ) {
      response = failure(detail);
    } else if (expected === 'succeeded' && calls.length === 0) {
      response = 'delegated';
    }
    sessions.push({ target: footer[1], calls, response, expected });
    calls = [];
    inTool = false;
  }
  if (opened.size || inTool) {
    throw new Error('Interrupted recording');
  }
  return sessions;
}

function fromEvidence(target, ok, calls, answer, detail) {
  const response = !ok ? failure(detail) : answer ? 'answer' : 'empty';
  let expected = 'failed';
  if (ok && calls.includes(true)) {
    expected = 'succeeded';
  } else if (ok && !calls.length && !answer) {
    expected = 'no progress';
  }
  return { target, calls, response, expected };
}

function record(text) {
  const sessions = [];
  for (const section of text.split(/^### /m).slice(1)) {
    const header = /^(formal-ai|qwen)\nstatus: (ok|failed)\n/.exec(section);
    if (!header) {
      break;
    }
    const calls = [...section.matchAll(/^- \w+ \[(ok|failed)\]$/gm)].map(
      (m) => m[1] === 'ok'
    );
    const answer = /\nfinal answer:\n(?!\(no output\))/.test(section);
    sessions.push(
      fromEvidence(
        header[1],
        header[2] === 'ok',
        calls,
        answer,
        section.match(/^failure: (.*)$/m)?.[1] ?? ''
      )
    );
  }
  return sessions;
}

function agentLog(text) {
  const target = /^Target: (formal-ai|qwen)$/m.exec(text)?.[1];
  if (!target || !/^Finished: /m.test(text)) {
    return [];
  }
  const calls = [
    ...text.matchAll(/^ +round \d+: \w+ ok=(true|false) args=/gm),
  ].map((m) => m[1] === 'true');
  const detail = /^ +Error: (.*)$/m.exec(text)?.[1];
  const ok = !detail && /^ +Status: 2\d\d$/m.test(text);
  if (ok && !text.includes('=== Agentic execution transcript ===')) {
    return [
      { target, calls: [], response: 'delegated', expected: 'succeeded' },
    ];
  }
  return [
    fromEvidence(
      target,
      ok,
      calls,
      text.includes('\n=== Final speech ==='),
      detail ?? ''
    ),
  ];
}

export function convertOutput(text, prompt = '') {
  const normalized = text.replaceAll('\r\n', '\n');
  const sessions = normalized.startsWith('### ')
    ? record(normalized)
    : normalized.startsWith('=== Start Command')
      ? agentLog(normalized)
      : timeline(normalized);
  if (
    !sessions.length ||
    sessions.length > 2 ||
    new Set(sessions.map((s) => s.target)).size !== sessions.length ||
    sessions.some((s) => s.calls.length > 64)
  ) {
    throw new Error(
      'Incomplete, unsupported or oversized recording. Review before another run.'
    );
  }
  return { task: intent(prompt), sessions };
}

function read(file) {
  const stat = fs.lstatSync(file);
  if (!stat.isFile() || stat.size > maxBytes) {
    throw new Error('Expected a regular recording up to 16 MiB');
  }
  return fs.readFileSync(file, 'utf8');
}

// Group by task and stamp. Prefer the emitted timeline. Older non-summary
// runs sometimes have an empty timeline and only per-target logs.
function* scan(dir) {
  const entries = fs
    .readdirSync(dir, { withFileTypes: true })
    .sort((a, b) => a.name.localeCompare(b.name));
  const groups = new Map();
  const add = (stamp, key, file) => {
    if (!groups.has(stamp)) {
      groups.set(stamp, {});
    }
    groups.get(stamp)[key] = file;
  };
  const task = entries.some((e) => e.isFile() && e.name === 'prompt.md');
  for (const entry of entries) {
    const file = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      if (task && ['formal-ai', 'qwen'].includes(entry.name)) {
        for (const child of fs.readdirSync(file, { withFileTypes: true })) {
          if (child.isFile() && child.name.endsWith('.log')) {
            add(
              child.name.slice(0, -4),
              entry.name,
              path.join(file, child.name)
            );
          }
        }
      } else {
        yield* scan(file);
      }
    }
    const match = /^(.+)\.(cli-output\.log|run-record\.txt)$/.exec(entry.name);
    if (entry.isFile() && match) {
      add(match[1], match[2], file);
    }
  }
  const prompt = task ? read(path.join(dir, 'prompt.md')) : '';
  for (const [, files] of [...groups].sort(([a], [b]) => a.localeCompare(b))) {
    const source = ['cli-output.log', 'run-record.txt'].find(
      (k) => files[k] && fs.lstatSync(files[k]).size
    );
    if (source) {
      yield convertOutput(read(files[source]), prompt);
    } else {
      const sessions = ['formal-ai', 'qwen']
        .filter((k) => files[k])
        .flatMap((k) => convertOutput(read(files[k])).sessions);
      if (!sessions.length) {
        throw new Error(
          'Empty recording. Review interrupted runs before continuing.'
        );
      }
      yield { task: intent(prompt), sessions };
    }
  }
}

function readStdin() {
  const buffer = Buffer.alloc(64 * 1024);
  const chunks = [];
  let bytes = 0;
  for (;;) {
    const length = fs.readSync(0, buffer, 0, buffer.length, null);
    if (!length) {
      return Buffer.concat(chunks).toString('utf8');
    }
    bytes += length;
    if (bytes > maxBytes) {
      throw new Error('Oversized recording');
    }
    chunks.push(Buffer.from(buffer.subarray(0, length)));
  }
}

export function convertRuns(inputs) {
  const cases = new Map();
  const include = (run) => {
    const key = JSON.stringify(run);
    const entry = cases.get(key) ?? { ...run, count: 0 };
    entry.count++;
    cases.set(key, entry);
  };
  for (const input of inputs) {
    if (input === '-') {
      include(convertOutput(readStdin()));
    } else if (fs.lstatSync(input).isDirectory()) {
      for (const run of scan(input)) {
        include(run);
      }
    } else {
      const prompt = path.join(path.dirname(input), 'prompt.md');
      include(
        convertOutput(read(input), fs.existsSync(prompt) ? read(prompt) : '')
      );
    }
  }
  if (!cases.size) {
    throw new Error('No recordings found');
  }
  return [...cases.values()].sort((a, b) => b.count - a.count);
}

// Verify a private temporary copy before publishing a fixture on stdout.
// The replay suite stubs fetch, uses no subprocesses and needs no AI runtime.
function verify(json) {
  const dir = fs.mkdtempSync(path.join(tmpdir(), 'start-replay-'));
  try {
    const file = path.join(dir, 'cases.json');
    fs.writeFileSync(file, json, { mode: 0o600 });
    const result = spawnSync(
      process.versions.bun ? process.execPath : 'bun',
      ['test', './test/natural-language-replay.js'],
      {
        cwd: fileURLToPath(new URL('../js/', import.meta.url)),
        env: {
          ...process.env,
          START_REPLAY_FIXTURE: file,
          START_FORMAL_AI_E2E: '0',
        },
        timeout: 30 * 60 * 1000,
        stdio: ['ignore', 2, 2],
      }
    );
    if (result.error || result.status !== 0) {
      throw new Error('Offline replay failed');
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

if (
  process.argv[1] &&
  import.meta.url === pathToFileURL(process.argv[1]).href
) {
  try {
    const check = process.argv[2] === '--verify';
    const cases = convertRuns(process.argv.slice(check ? 3 : 2));
    const json = JSON.stringify(cases, null, 2);
    if (check) {
      verify(json);
    }
    console.log(json);
    console.error(
      `Converted ${cases.reduce((sum, r) => sum + r.count, 0)} runs into ${cases.length} cases. Review and replay before requesting another live run.`
    );
  } catch {
    console.error(
      'Conversion incomplete. Supply task directories, recording files or - for stdout. Review missing, oversized or partial captures before another run.'
    );
    process.exitCode = 1;
  }
}
