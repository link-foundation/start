#!/usr/bin/env bun
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const cwd = mkdtempSync(join(tmpdir(), 'start-bun-node-version-'));
try {
  writeFileSync(
    join(cwd, 'package.json'),
    JSON.stringify({ scripts: { probe: 'sh -c "node --version"' } })
  );
  for (const flags of [[], ['--bun']]) {
    const result = Bun.spawnSync({
      cmd: [process.execPath, 'run', ...flags, 'probe'],
      cwd,
      stdin: 'ignore',
      stdout: 'pipe',
      stderr: 'pipe',
    });
    console.log(JSON.stringify({
      flags,
      exitCode: result.exitCode,
      stdout: result.stdout.toString(),
      stderr: result.stderr.toString(),
    }));
  }
} finally {
  rmSync(cwd, { force: true, recursive: true });
}
