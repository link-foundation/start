#!/usr/bin/env bun
import assert from 'node:assert/strict';
import {
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const binary = process.argv[2];
assert.ok(binary, 'Pass the path to the compiled Rust start executable');
const runtimeRoot = process.env.START_FORMAL_AI_ROOT;
assert.ok(
  runtimeRoot,
  'Set START_FORMAL_AI_ROOT to a qualified local Formal AI checkout'
);
const cli = fileURLToPath(new URL('../../js/src/bin/cli.js', import.meta.url));
const root = mkdtempSync(join(tmpdir(), 'start-289-shadow-live-'));
const requests = [];
const targets = ['formal-ai', 'qwen'];
const fixture = 'shadow live read-only sample';
const read = 'show contents of snippet.mjs';
const shell = 'echo shadow shell';
const shellSlug = 'echo-shadow-shell';
const readSlug = 'show-contents-of-snippet-mjs';
const server = Bun.serve({
  hostname: '127.0.0.1',
  port: 0,
  async fetch(request) {
    requests.push({
      path: new URL(request.url).pathname,
      method: request.method,
      body: await request.json(),
    });
    return new Response('local shadow receipt');
  },
});

try {
  for (const [edition, entry] of [
    ['JavaScript', [process.execPath, cli]],
    ['Rust', [resolve(binary)]],
  ]) {
    const cwd = join(root, edition, 'workspace');
    const config = join(root, edition, 'config');
    const configDir = join(config, 'start-command');
    mkdirSync(cwd, { recursive: true });
    mkdirSync(configDir, { recursive: true });
    const file = join(cwd, 'snippet.mjs');
    const text = `export const message = '${fixture}';\n`;
    writeFileSync(file, text);
    const base = `http://127.0.0.1:${server.port}`;
    writeFileSync(
      join(configDir, 'shadow.lino'),
      [
        'shadow:',
        '  enabled true',
        '  targets:',
        '    "formal-ai"',
        '    "qwen"',
        '  prDir "../pr"',
        '  logDir "receipts"',
        `  formalAiBaseUrl "${base}/formal-ai"`,
        `  qwenBaseUrl "${base}/qwen"`,
        '',
      ].join('\n')
    );
    const env = {
      ...Object.fromEntries(
        Object.entries(process.env).filter(([key]) => !key.startsWith('START_'))
      ),
      XDG_CONFIG_HOME: config,
      START_APP_FOLDER: join(root, edition, 'store'),
      START_LOG_DIR: join(root, edition, 'logs'),
      START_DISABLE_SUBSTITUTIONS: '1',
      START_DISABLE_AUTO_ISSUE: '1',
      START_DISABLE_LOG_UPLOAD: '1',
      START_DISABLE_TRACKING: '1',
      START_FORMAL_AI_ROOT: resolve(runtimeRoot),
      START_FORMAL_AI_EFFECTS: 'read-only',
    };
    for (const key of [
      'START_FORMAL_AI_NODE',
      'START_FORMAL_AI_EXPECTED_REVISION',
    ]) {
      if (process.env[key]) env[key] = process.env[key];
    }
    for (const [argv, prompt, stdout] of [
      [['--', shell], shell, 'shadow shell'],
      [['--', shell], shell, 'shadow shell'],
      [['--use-formal-ai', '--', read], read, fixture],
    ]) {
      requests.length = 0;
      const child = Bun.spawn({
        cmd: [...entry, ...argv],
        cwd,
        env,
        stdin: 'ignore',
        stdout: 'pipe',
        stderr: 'pipe',
      });
      const [code, output, error] = await Promise.all([
        child.exited,
        child.stdout.text(),
        child.stderr.text(),
      ]);
      assert.equal(code, 0, error);
      assert.ok(output.includes(stdout), output);
      assert.deepEqual(
        requests.sort((a, b) => a.path.localeCompare(b.path)),
        targets.map((model) => ({
          path: `/${model}/chat/completions`,
          method: 'POST',
          body: { model, messages: [{ role: 'user', content: prompt }] },
        }))
      );
    }
    assert.equal(readFileSync(file, 'utf8'), text);
    const saved = join(root, edition, 'pr', 'receipts');
    for (const [slug, count] of [
      [shellSlug, 2],
      [readSlug, 1],
    ]) {
      for (const target of targets) {
        const directory = join(saved, slug, target);
        const logs = readdirSync(directory);
        assert.equal(logs.length, count);
        for (const log of logs) {
          assert.match(
            readFileSync(join(directory, log), 'utf8'),
            /Status: 200\n\nlocal shadow receipt/
          );
        }
      }
    }
    console.log(
      `${edition}: shell and real Formal AI read completed, fixture bytes unchanged, six shadow receipts saved`
    );
  }
} finally {
  server.stop(true);
  rmSync(root, { recursive: true, force: true });
}
