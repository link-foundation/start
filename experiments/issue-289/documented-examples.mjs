#!/usr/bin/env bun
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import examples from '../../docs/examples/tested-examples.json' with { type: 'json' };

const binary = process.argv[2];
assert.ok(binary, 'Pass the path to the compiled Rust start executable');
const cli = fileURLToPath(new URL('../../js/src/bin/cli.js', import.meta.url));
const root = mkdtempSync(join(tmpdir(), 'start-289-doc-list-'));
const list = examples.examples.find((example) => example.id === 'status-json');
const defaultImage = examples.examples.find(
  (example) => example.id === 'docker-default-image'
);
const boxImage = examples.examples.find(
  (example) => example.id === 'docker-box-js'
);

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
      START_DISABLE_SUBSTITUTIONS: '1',
    };
    const run = (args) => {
      const result = Bun.spawnSync({ cmd: [...entry, ...args], cwd, env });
      assert.equal(result.exitCode, 0, result.stderr.toString());
      return result.stdout.toString();
    };
    assert.deepEqual(JSON.parse(run(list.parseOnly.argv)), {
      count: 0,
      executions: [],
    });
    assert.match(
      run(['--', 'echo', 'doc-list-fixture']),
      /^doc-list-fixture\r?$/m
    );
    const { count, executions: records } = JSON.parse(run(list.parseOnly.argv));
    assert.equal(count, 1);
    assert.equal(records.length, 1);
    assert.equal(records[0].command, 'echo doc-list-fixture');
    assert.equal(records[0].status, 'executed');
    assert.equal(records[0].exitCode, 0);
    console.log(
      `${edition}: documented JSON list returned an empty store and then the successful fixture record`
    );
    if (process.argv.includes('--docker-default-image')) {
      assert.match(run(defaultImage.parseOnly.argv), /^hello from docker\r?$/m);
      console.log(
        `${edition}: documented Docker command ran with its default image`
      );
    }
    if (process.argv.includes('--docker-box-js')) {
      assert.match(run(boxImage.parseOnly.argv), /^\d+\.\d+\.\d+\r?$/m);
      console.log(
        `${edition}: Bun returned its version inside the documented Box image`
      );
    }
  }
} finally {
  rmSync(root, { recursive: true, force: true });
}
