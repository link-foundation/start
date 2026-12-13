import { it, expect } from 'bun:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import contracts from '../../parity/fixtures/contracts.json' with { type: 'json' };

const fixtures = contracts['shadow-mode'];

const cli = path.resolve(import.meta.dirname, '../src/bin/cli.js');
const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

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
  it(`shadow CLI: ${fixture.name}`, async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'start-shadow-'));
    const calls = [];
    const observed = path.join(root, 'observed.txt');
    const server = Bun.serve({
      hostname: '127.0.0.1',
      port: 0,
      async fetch(request) {
        const body = await request.json();
        const endpoint = new globalThis.URL(request.url).pathname;
        calls.push({ endpoint, method: request.method, body });
        // A synchronous mirror would wait for this receipt before running cat.
        for (let attempt = 0; attempt < 200; attempt++) {
          if (fs.existsSync(observed)) {
            if (fs.existsSync(path.join(root, fixture.expectedRoot))) {
              return new globalThis.Response(
                'shadow wrote before command completion',
                {
                  status: 500,
                }
              );
            }
            const reply = fixtures.endpoints[body.model];
            return new globalThis.Response(reply.body, {
              status: reply.status,
            });
          }
          await delay(25);
        }
        return new globalThis.Response('primary command did not run', {
          status: 504,
        });
      },
    });
    try {
      fs.writeFileSync(path.join(root, 'fixture.txt'), fixtures.fileContents);
      const config = path.join(root, 'config', 'start-command');
      fs.mkdirSync(config, { recursive: true });
      const base = `http://127.0.0.1:${server.port}`;
      const settings = Buffer.concat([
        Buffer.from(fixture.config.replaceAll('@BASE@', base)),
        Buffer.from(fixture.trailingBytes ?? []),
      ]);
      fs.writeFileSync(
        path.join(config, 'shadow.json'),
        '{"enabled":true,"targets":["formal-ai"]}'
      );
      if (settings.length > 0) {
        fs.writeFileSync(path.join(config, 'shadow.lino'), settings);
      }
      const env = {};
      if (fixture.mode) {
        env.START_SHADOW_MODE = fixture.mode;
      }
      if (fixture.envTargets) {
        env.START_SHADOW_TARGETS = fixture.envTargets;
      }
      if (fixture.verbose) {
        env.START_VERBOSE = '1';
      }
      const args = fixture.flag ? ['--shadow'] : [];
      const result = await run(root, env, [...args, '--', ...fixtures.argv]);
      expect(result.status).toBe(0);
      expect(result.stdout).toContain(fixtures.fileContents);
      expect(fs.existsSync(observed)).toBe(true);
      const taskDir = path.join(root, fixture.expectedRoot, fixtures.taskName);
      const request = fixtures.argv.join(' ');
      expect(calls.map((call) => call.body.model).sort()).toEqual(
        fixture.expectedTargets
      );
      for (const diagnostic of [
        '[shadow] invalid shadow.lino; expected a shadow: definition',
        '[shadow] could not read shadow.lino',
      ]) {
        expect(result.stderr.includes(diagnostic)).toBe(
          fixture.expectedDiagnostic === diagnostic
        );
      }
      if (fixture.expectedTargets.length === 0) {
        expect(fs.existsSync(taskDir)).toBe(false);
        return;
      }
      expect(fs.readFileSync(path.join(taskDir, 'prompt.md'), 'utf8')).toBe(
        `# ${request}\n\n\`\`\`text\n${request}\n\`\`\`\n`
      );
      for (const call of calls) {
        const { model } = call.body;
        expect(call.endpoint).toBe(`/${model}/chat/completions`);
        expect(call.method).toBe('POST');
        expect(call.body).toEqual({
          model,
          messages: [{ role: 'user', content: request }],
        });
        const target = path.join(taskDir, model);
        const [file] = fs.readdirSync(target);
        expect(file.endsWith('.log')).toBe(true);
        const log = fs.readFileSync(path.join(target, file), 'utf8');
        expect(log).toContain(
          `Status: ${fixtures.endpoints[model].status}\n\n${fixtures.endpoints[model].body}`
        );
      }
    } finally {
      server.stop(true);
      fs.rmSync(root, { recursive: true, force: true });
    }
  }, 15000);
}

it('keeps the command exit status when the shadow directory is unusable', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'start-shadow-error-'));
  try {
    const blocked = path.join(root, 'blocked');
    fs.writeFileSync(blocked, 'regular file');
    const result = await run(
      root,
      { START_SHADOW_MODE: '1', START_SHADOW_LOG_DIR: blocked },
      ['--', 'exit 7']
    );
    expect(result.status).toBe(7);
    expect(result.stderr).toContain('[shadow] could not save logs:');
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

it('keeps every receipt when launches overlap on the same task slug', async () => {
  const root = fs.mkdtempSync(
    path.join(os.tmpdir(), 'start-shadow-collision-')
  );
  try {
    const env = { START_SHADOW_MODE: '1', START_SHADOW_TARGETS: 'qwen' };
    const commands = ['echo wow', 'echo wow', 'echo wow!'];
    const results = await Promise.all(
      commands.map((command) => run(root, env, ['--', command]))
    );
    expect(results.map((result) => result.status)).toEqual([0, 0, 0]);
    const collection = path.join(root, '.start-shadow');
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
