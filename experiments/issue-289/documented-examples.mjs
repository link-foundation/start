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

async function verifyNamedScreen(run, edition, cwd, env) {
  const name = `start-289-${edition}-${process.pid}`;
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
    const list = run(['--list']);
    assert.ok(list.includes('  count 2\n'));
    assert.ok(list.includes(`    ${running.uuid}\n`));
    assert.match(list, /^      status executing$/m);
    assert.match(list, /^      status executed$/m);
    console.log(
      `${edition}: named session reports executing and appears in the list`
    );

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
    assert.equal(
      run(['--list']).trimEnd(),
      'executions\n  count 0\n  records ()'
    );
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
    const { uuid } = records[0];
    assert.match(uuid, /^[0-9a-f-]{36}$/);
    const linksList = run(['--list']);
    assert.ok(
      linksList.startsWith(`executions\n  count 1\n  records\n    ${uuid}\n`)
    );
    assert.match(linksList, /^      command "echo doc-list-fixture"$/m);
    assert.match(linksList, /^      status executed$/m);
    const linksStatus = run([
      '--status',
      uuid,
      '--output-format',
      'links-notation',
    ]);
    assert.ok(linksStatus.startsWith(`${uuid}\n`));
    assert.ok(linksStatus.split('\n').includes(`  uuid ${uuid}`));
    assert.match(linksStatus, /^  command "echo doc-list-fixture"$/m);
    assert.match(linksStatus, /^  status executed$/m);
    console.log(
      `${edition}: documented JSON list returned an empty store and then the successful fixture record`
    );
    console.log(
      `${edition}: default Links Notation list and explicit UUID status returned the same executed record`
    );
    if (process.argv.includes('--named-screen-status')) {
      await verifyNamedScreen(run, edition, cwd, env);
    }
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
