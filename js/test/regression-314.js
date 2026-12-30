import { expect, it } from 'bun:test';
import { spawnSync } from 'node:child_process';
import { resolve } from 'node:path';

it.skipIf(process.platform !== 'linux')(
  'resume-all verifies a surviving shell and replaces a stale watcher (#314)',
  () => {
    const result = spawnSync(
      'python3',
      [
        resolve(import.meta.dir, '../../experiments/issue-314/probe.py'),
        process.execPath,
        resolve(import.meta.dir, '../src/bin/cli.js'),
      ],
      { encoding: 'utf8' }
    );
    expect(result.status, result.stderr).toBe(0);
  },
  30000
);
