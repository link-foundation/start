import { it, expect } from 'bun:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import contracts from '../../parity/fixtures/contracts.json' with { type: 'json' };

// The shipped default per-target env grants (js/src/lib/natural-language-config.js)
// ride in the request body for targets that declare a grant (formal-ai gets
// the workspace install grant by default); qwen and unknown targets carry none.
import { DEFAULT_TARGET_GRANTS } from '../src/lib/natural-language-config.js';

const fixtures = contracts['natural-language-mode'];

const cli = path.resolve(import.meta.dirname, '../src/bin/cli.js');

function run(root, env, args) {
  const childEnv = Object.fromEntries(
    Object.entries(process.env).filter(([key]) => !key.startsWith('START_'))
  );
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [cli, ...args], {
      cwd: root,
      env: {
        ...childEnv,
        XDG_CONFIG_HOME: path.join(root, 'config'),
        START_LOG_DIR: path.join(root, 'execution-logs'),
        START_DISABLE_TRACKING: '1',
        START_DISABLE_SUBSTITUTIONS: '1',
        START_DISABLE_AUTO_ISSUE: '1',
        START_DISABLE_LOG_UPLOAD: '1',
        ...env,
      },
      stdio: ['ignore', 'pipe', 'pipe'],
      timeout: 10000,
    });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (data) => (stdout += data));
    child.stderr.on('data', (data) => (stderr += data));
    child.on('error', reject);
    child.on('close', (status) => resolve({ status, stdout, stderr }));
  });
}

for (const fixture of fixtures.cases) {
  it(`natural-language CLI: ${fixture.name}`, async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'start-nl-'));
    const calls = [];
    const observed = path.join(root, 'observed.txt');
    const server = Bun.serve({
      hostname: '127.0.0.1',
      port: 0,
      async fetch(request) {
        const body = await request.json();
        const endpoint = new globalThis.URL(request.url).pathname;
        calls.push({ endpoint, method: request.method, body });
        const reply = fixtures.endpoints[body.model];
        return new globalThis.Response(reply.body, {
          status: reply.status,
        });
      },
    });
    try {
      fs.writeFileSync(path.join(root, 'fixture.txt'), fixtures.fileContents);
      const config = path.join(root, 'config', 'start-command');
      fs.mkdirSync(config, { recursive: true });
      const base = `http://127.0.0.1:${server.port}`;
      fs.writeFileSync(
        path.join(
          config,
          fixture.json ? 'natural-language.json' : 'natural-language.lino'
        ),
        Buffer.concat([
          Buffer.from(fixture.config.replaceAll('@BASE@', base)),
          Buffer.from(fixture.trailingBytes ?? []),
        ])
      );
      const env = fixture.verbose ? { START_VERBOSE: '1' } : {};
      if (fixture.mode) {
        env.START_NL_MODE = fixture.mode;
      }
      if (fixture.envTargets) {
        env.START_NL_TARGETS = fixture.envTargets;
      }
      const args = fixture.flag ? ['--natural-language'] : [];
      const result = await run(root, env, [...args, '--', ...fixtures.argv]);
      expect(result.status).toBe(0);
      if (fixture.expectedDiagnostic) {
        expect(result.stderr).toContain(fixture.expectedDiagnostic);
      }
      const taskDir = path.join(root, fixture.expectedRoot, fixtures.taskName);
      const request = fixtures.argv.join(' ');
      if (fixture.expectedTargets.length === 0) {
        // Mode off: the input runs as a real shell command (default mode).
        expect(result.stdout).toContain(fixtures.fileContents);
        expect(fs.existsSync(observed)).toBe(true);
        expect(calls).toHaveLength(0);
        expect(fs.existsSync(taskDir)).toBe(false);
        return;
      }
      // Mode on: the input is natural language; the shell contract does not run.
      expect(fs.existsSync(observed)).toBe(false);
      expect(calls.map((call) => call.body.model).sort()).toEqual(
        fixture.expectedTargets
      );
      expect(fs.readFileSync(path.join(taskDir, 'prompt.md'), 'utf8')).toBe(
        `# ${request}\n\n\`\`\`text\n${request}\n\`\`\`\n`
      );
      for (const call of calls) {
        const { model } = call.body;
        expect(call.endpoint).toBe(`/${model}/chat/completions`);
        expect(call.method).toBe('POST');
        const grant = fixture.grant ?? DEFAULT_TARGET_GRANTS[model];
        expect(call.body).toEqual({
          model,
          messages: [{ role: 'user', content: request }],
          ...(grant ? { env: { ...grant } } : {}),
        });
        expect(result.stdout).toContain(fixtures.endpoints[model].body);
        const target = path.join(taskDir, model);
        const [file] = fs.readdirSync(target);
        expect(file.endsWith('.log')).toBe(true);
        const log = fs.readFileSync(path.join(target, file), 'utf8');
        // The readable renderer records the status line, then carries the raw
        // receipt body in a labeled appendix section, so the two are no longer
        // adjacent: each is checked on its own line.
        expect(log).toContain(`Status: ${fixtures.endpoints[model].status}`);
        const appendix = log.indexOf('=== Raw receipt body (appendix) ===');
        expect(appendix).toBeGreaterThan(-1);
        expect(log.slice(appendix)).toContain(fixtures.endpoints[model].body);
      }
    } finally {
      server.stop(true);
      fs.rmSync(root, { recursive: true, force: true });
    }
  }, 15000);
}

it('reports a failure when the natural-language directory is unusable', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'start-nl-error-'));
  try {
    const blocked = path.join(root, 'blocked');
    fs.writeFileSync(blocked, 'regular file');
    const result = await run(
      root,
      { START_NL_MODE: '1', START_NL_LOG_DIR: blocked },
      ['--', 'exit 7']
    );
    expect(result.status).toBe(1);
    expect(result.stderr).toContain('[natural-language] could not save logs:');
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

it('keeps every receipt when launches overlap on the same task slug', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'start-nl-collision-'));
  try {
    const env = { START_NL_MODE: '1', START_NL_TARGETS: 'qwen' };
    const commands = ['echo wow', 'echo wow', 'echo wow!'];
    const results = await Promise.all(
      commands.map((command) => run(root, env, ['--', command]))
    );
    expect(results.map((result) => result.status)).toEqual([0, 0, 0]);
    const collection = path.join(root, '.start-nl');
    expect(fs.readdirSync(collection).sort()).toEqual([
      'echo-wow',
      'echo-wow-2',
    ]);
    const counts = new Map();
    for (const dir of fs.readdirSync(collection)) {
      const task = path.join(collection, dir);
      const prompt = fs.readFileSync(path.join(task, 'prompt.md'), 'utf8');
      const logs = fs.readdirSync(path.join(task, 'qwen'));
      expect(
        fs.readFileSync(path.join(task, 'qwen', logs[0]), 'utf8')
      ).toContain('Error: endpoint not configured');
      counts.set(prompt.split('\n')[0], logs.length);
    }
    expect(counts.get('# echo wow')).toBe(2);
    expect(counts.get('# echo wow!')).toBe(1);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

it('records the model thinking in the per-target log', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'start-nl-thinking-'));
  // A reasoning-model reply: the thinking rides in reasoning_content, and the
  // Formal AI structured thinking in thinking_steps. The per-target log must
  // record both, never lose them (mirrors the Rust regression_286 test).
  const server = Bun.serve({
    hostname: '127.0.0.1',
    port: 0,
    fetch() {
      const reply = {
        choices: [
          {
            message: {
              role: 'assistant',
              content: 'checked the note',
              reasoning_content: 'qwen thought about the note',
              thinking_steps: [
                { step: 'dispatch_handler', detail: 'read_file' },
              ],
            },
            finish_reason: 'stop',
          },
        ],
      };
      return new globalThis.Response(JSON.stringify(reply), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    },
  });
  try {
    const env = {
      START_NL_MODE: '1',
      START_NL_TARGETS: 'qwen',
      START_NL_QWEN_BASE_URL: `http://127.0.0.1:${server.port}`,
    };
    const result = await run(root, env, ['--', 'double-check the note']);
    expect(result.status, result.stderr).toBe(0);
    const task = path.join(root, '.start-nl', 'double-check-the-note');
    const [file] = fs.readdirSync(path.join(task, 'qwen'));
    expect(file.endsWith('.log')).toBe(true);
    const log = fs.readFileSync(path.join(task, 'qwen', file), 'utf8');
    // The model's thinking is recorded in the per-target log, never lost.
    expect(log).toContain('qwen thought about the note');
    expect(log).toContain('thinking_steps');
  } finally {
    server.stop(true);
    fs.rmSync(root, { recursive: true, force: true });
  }
}, 15000);

it('publishes and reuses full-length task names in both collections', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'start-nl-long-'));
  const slug = 'a'.repeat(255);
  const env = {
    START_NL_MODE: '1',
    START_NL_TARGETS: 'qwen',
    START_NL_LOG_DIR: path.join(root, 'local'),
    START_NL_PR_DIR: path.join(root, 'dataset'),
  };
  try {
    for (const request of [slug, `${slug}!`, slug]) {
      const result = await run(root, env, ['--', request]);
      expect(result.status, result.stderr).toBe(0);
    }
    const second = `${'a'.repeat(253)}-2`;
    for (const collection of [env.START_NL_LOG_DIR, env.START_NL_PR_DIR]) {
      for (const [name, count] of [
        [slug, 2],
        [second, 1],
      ]) {
        const dir = path.join(collection, name);
        expect(fs.statSync(path.join(dir, 'prompt.md')).isFile()).toBe(true);
        expect(fs.readdirSync(path.join(dir, 'qwen'))).toHaveLength(count);
      }
    }
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});
