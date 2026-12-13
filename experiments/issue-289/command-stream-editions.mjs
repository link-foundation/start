#!/usr/bin/env bun
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const binary = process.argv[2];
assert.ok(binary, 'Pass the path to the compiled Rust start executable');
const cli = fileURLToPath(new URL('../../js/src/bin/cli.js', import.meta.url));
const appFolder = mkdtempSync(join(tmpdir(), 'start-289-stream-audit-'));
const env = {
  ...process.env,
  START_APP_FOLDER: appFolder,
  START_LOG_DIR: appFolder,
  START_DISABLE_TRACKING: '1',
  START_DISABLE_LOG_UPLOAD: '1',
  START_DISABLE_AUTO_ISSUE: '1',
  START_USE_COMMAND_STREAM: '0',
};

try {
  for (const [edition, entry] of [
    ['JavaScript', [process.execPath, cli]],
    ['Rust', [resolve(binary)]],
  ]) {
    for (const optIn of [false, true]) {
      const options = optIn ? ['--use-command-stream'] : [];
      const result = Bun.spawnSync({
        cmd: [...entry, ...options, '--', 'echo', 'stream-audit-child'],
        cwd: appFolder,
        env,
      });
      const output = result.stdout.toString();
      assert.equal(result.exitCode, 0, result.stderr.toString());
      console.log(edition, {
        optIn,
        childOutput: output.split(/\r?\n/).includes('stream-audit-child'),
        commandStreamMarker: output.includes('Using command-stream library'),
      });
    }
  }
} finally {
  rmSync(appFolder, { recursive: true, force: true });
}
