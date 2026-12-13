#!/usr/bin/env bun
/** Compare inherited preload options with local paths on each Bun platform. */
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const directory = mkdtempSync(join(tmpdir(), 'start-preload-'));
try {
  const withSpaces = join(directory, 'directory with spaces');
  mkdirSync(withSpaces);
  const script = join(directory, 'child.mjs');
  writeFileSync(script, 'console.log(globalThis.startPreload === true);\n');
  for (const root of [directory, withSpaces]) {
    const preload = join(root, 'preload.mjs');
    writeFileSync(preload, 'globalThis.startPreload = true;\n');
    const nativePath =
      process.platform === 'win32' ? preload.replaceAll('\\', '/') : preload;
    const options = [
      ['file URL', `--preload=${Bun.pathToFileURL(preload).href}`],
      ['quoted path', JSON.stringify(`--preload=${nativePath}`)],
    ];
    for (const [label, option] of options) {
      const { exitCode, stdout, stderr } = Bun.spawnSync(
        [process.execPath, script],
        { env: { ...process.env, BUN_OPTIONS: option } }
      );
      const loaded = stdout.toString().trim() === 'true';
      console.log({ label, option, exitCode, loaded, error: stderr.toString() });
      if (label === 'quoted path') {
        assert.equal(exitCode, 0);
        assert.ok(loaded);
      }
    }
  }
} finally {
  rmSync(directory, { recursive: true, force: true });
}
