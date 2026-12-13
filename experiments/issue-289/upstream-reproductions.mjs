#!/usr/bin/env bun
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

async function reproduceCodecComments() {
  const { stripComments } =
    await import('../../js/node_modules/links-notation/dist/index.js');
  const { decode } =
    await import('../../js/node_modules/lino-objects-codec/src/index.js');
  const notation =
    '(\n  # only mirror to Qwen\n  enabled true\n  label "# kept"\n)';
  const options = {
    readableOnly: true,
    rejectDuplicateKeys: true,
    maxDepth: 8,
  };
  const expected = { enabled: true, label: '# kept' };
  const result = decode({ notation, ...options });
  console.log('raw:', JSON.stringify(result));
  const filtered = decode({ notation: stripComments(notation), ...options });
  console.log('filtered:', JSON.stringify(filtered));
  assert.deepEqual(filtered, expected);
  assert.notDeepEqual(result, expected);
}

function reproduceBunNodeVersion() {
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
      console.log(
        JSON.stringify({
          flags,
          exitCode: result.exitCode,
          stdout: result.stdout.toString(),
          stderr: result.stderr.toString(),
        })
      );
    }
  } finally {
    rmSync(cwd, { force: true, recursive: true });
  }
}

switch (process.argv[2]) {
  case 'codec-comments':
    await reproduceCodecComments();
    break;
  case 'bun-node-version':
    reproduceBunNodeVersion();
    break;
  default:
    console.error(
      'Choose the codec-comments or bun-node-version reproduction.'
    );
    process.exitCode = 2;
}
