#!/usr/bin/env bun
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const binary = process.argv[2];
assert.ok(binary, 'Pass the path to the compiled Rust start executable');
const cli = fileURLToPath(new URL('../../js/src/bin/cli.js', import.meta.url));
const root = mkdtempSync(join(tmpdir(), 'start-289-screen-status-'));

try {
  for (const [edition, entry] of [
    ['JavaScript', [process.execPath, cli]],
    ['Rust', [resolve(binary)]],
  ]) {
    const cwd = join(root, edition);
    mkdirSync(cwd);
    const env = {
      ...Object.fromEntries(
        Object.entries(process.env).filter(([key]) => !key.startsWith('START_'))
      ),
      XDG_CONFIG_HOME: join(cwd, 'config'),
      START_APP_FOLDER: join(cwd, 'store'),
      START_LOG_DIR: join(cwd, 'logs'),
      START_DISABLE_AUTO_ISSUE: '1',
      START_DISABLE_LOG_UPLOAD: '1',
    };
    const name = `start-289-${edition}-${process.pid}`;
    const run = (args) => {
      const result = Bun.spawnSync({ cmd: [...entry, ...args], cwd, env });
      assert.equal(result.exitCode, 0, result.stderr.toString());
      return result.stdout.toString();
    };
    const status = () =>
      JSON.parse(run(['--status', name, '--output-format', 'json']));

    try {
      run([
        '--isolated',
        'screen',
        '--session',
        name,
        '--detached',
        '--',
        'sh',
        '-c',
        'sleep 5; exit 7',
      ]);
      const running = status();
      assert.equal(running.status, 'executing');
      console.log(`${edition}: named session reports executing`);

      let completed = running;
      for (
        let attempt = 0;
        attempt < 30 && completed.status === 'executing';
        attempt++
      ) {
        await Bun.sleep(200);
        completed = status();
      }
      assert.equal(completed.uuid, running.uuid);
      assert.equal(completed.status, 'executed');
      assert.equal(completed.exitCode, 7);
      console.log(`${edition}: same named session reports exit 7`);
    } finally {
      Bun.spawnSync({ cmd: ['screen', '-S', name, '-X', 'quit'], cwd, env });
    }
  }
} finally {
  rmSync(root, { recursive: true, force: true });
}
