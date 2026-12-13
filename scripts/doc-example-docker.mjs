import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { basename, join } from 'node:path';

export function verifyHardenedDockerExample({
  implementation,
  context,
  run,
  assertReference,
}) {
  const cwd = join(context.cwd, 'docker-worker');
  mkdirSync(cwd, { mode: 0o755 });
  const apiToken = 'example-token-value';
  const workerValue = 'example-worker-value';
  writeFileSync(join(cwd, 'worker.env'), `WORKER_SETTING=${workerValue}\n`);
  writeFileSync(
    join(cwd, 'work'),
    [
      '#!/bin/sh',
      'set -eu',
      'test "$(id -u):$(id -g)" = 1000:1000',
      `test "$API_TOKEN" = '${apiToken}'`,
      `test "$WORKER_SETTING" = '${workerValue}'`,
      'test "$START_TIMEOUT_SECONDS" = 900',
      'touch /tmp/work-ran',
      'awk \'$2 == "/" && $4 ~ /^ro(,|$)/ { found = 1 } END { exit !found }\' /proc/mounts',
      "grep -Eq '^NoNewPrivs:[[:space:]]+1$' /proc/self/status",
      "grep -Eq '^CapEff:[[:space:]]+0+$' /proc/self/status",
      'echo "documented hardened work ran"',
      '',
    ].join('\n'),
    { mode: 0o755 }
  );
  const flags = [
    [
      '-i',
      'docker',
      '--image',
      'alpine:3.23',
      '--hardened',
      '--docker-user',
      '1000:1000',
    ],
    ['--env', 'API_TOKEN', '--env-file', './worker.env', '--timeout', '15m'],
    ['--volume', '"$PWD:/workspace:ro"', '--', '/workspace/work'],
  ];
  assertReference({
    file: 'README.md',
    text: `$ ${flags.map((line) => line.join(' ')).join(' \\\n  ')}`,
  });
  flags[2][1] = `${cwd}:/workspace:ro`;
  const scoped = {
    ...context,
    cwd,
    env: { ...context.env, API_TOKEN: apiToken },
  };
  const output = run(flags.flat(), scoped);
  assert.match(output, /^documented hardened work ran\r?$/m);
  const id = output.match(/^│ session +([0-9a-f-]{36})\r?$/m)?.[1];
  assert.ok(id, output);
  const status = run(['--status', id, '--output-format', 'json'], scoped);
  const record = JSON.parse(status);
  assert.equal(record.status, 'executed');
  assert.equal(record.exitCode, 0);
  assert.deepEqual(record.options.env, ['API_TOKEN']);
  assert.deepEqual(record.options.envFiles, [join(cwd, 'worker.env')]);
  const log = readFileSync(record.logPath, 'utf8');
  for (const text of [output, status, log]) {
    assert.ok(!text.includes(apiToken));
    assert.ok(!text.includes(workerValue));
  }
  console.log(
    `${implementation}: verified documented Docker hardening, environment and deadline`
  );
}

export function verifyDockerRuntime({ implementation, context, run, cli }) {
  const name = `${basename(context.cwd)}-sidecar`.toLowerCase();
  const network = `${name}-net`;
  const docker = (argv) =>
    spawnSync('docker', argv, { ...context, encoding: 'utf8' });
  const execute = (argv) => {
    const result = docker(argv);
    assert.ifError(result.error);
    assert.equal(result.status, 0, result.stderr);
    return result.stdout.trim();
  };
  execute(['network', 'create', '--internal', network]);
  try {
    run([
      '-i',
      'docker',
      '--init',
      '-d',
      '--session',
      name,
      '--image',
      'alpine:3.23',
      '--network',
      network,
      '--network-alias',
      'sidecar',
      '--label',
      'task.tool=codex',
      '--label',
      'task.url=https://github.com/o/r/issues/1',
      '--',
      'sleep',
      '30',
    ]);
    assert.equal(
      execute(['inspect', '-f', '{{.HostConfig.Init}}', name]),
      'true'
    );
    assert.equal(execute(['exec', name, 'cat', '/proc/1/comm']), 'docker-init');
    assert.equal(
      execute(['inspect', '-f', '{{index .Config.Labels "task.url"}}', name]),
      'https://github.com/o/r/issues/1'
    );
    assert.ok(
      execute([
        'ps',
        '--filter',
        'label=task.tool=codex',
        '--format',
        '{{.Names}}',
      ])
        .split('\n')
        .includes(name)
    );
    assert.match(
      run([
        '--isolated',
        'docker',
        '--image',
        'alpine:3.23',
        '--network',
        'bridge',
        '--network',
        network,
        '--',
        'ping',
        '-c',
        '1',
        'sidecar',
      ]),
      /1 packets transmitted, 1 packets received, 0% packet loss/
    );
    const streamName = `${name}-stream`;
    const missingNetwork = `${network}-missing`;
    const { command, prefix } = cli;
    const launch = (targetNetwork) =>
      spawnSync(
        command,
        [
          ...prefix,
          '--use-command-stream',
          '--isolated',
          'docker',
          '--detached',
          '--keep-container',
          '--session',
          streamName,
          '--image',
          'alpine:3.23',
          '--network',
          'bridge',
          '--network',
          targetNetwork,
          '--',
          'ping',
          '-c',
          '1',
          'sidecar',
        ],
        {
          ...context,
          encoding: 'utf8',
          env: {
            ...context.env,
            START_DEBUG: '1',
            COMMAND_STREAM_TRACE: 'false',
          },
        }
      );
    try {
      const failed = launch(missingNetwork);
      assert.ifError(failed.error);
      assert.notEqual(failed.status, 0);
      assert.match(failed.stdout + failed.stderr, /network .+ not found/i);
      assert.notEqual(docker(['inspect', streamName]).status, 0);

      const launched = launch(network);
      assert.ifError(launched.error);
      assert.equal(launched.status, 0, launched.stdout + launched.stderr);
      assert.equal(
        launched.stderr.match(/\[command-stream\] Launching docker\b/g)?.length,
        3,
        'expected command-stream for create, network connect, and start'
      );
      assert.equal(execute(['wait', streamName]), '0');
      assert.match(
        execute(['logs', streamName]),
        /1 packets transmitted, 1 packets received, 0% packet loss/
      );
    } finally {
      docker(['rm', '-f', streamName]);
    }
    console.log(
      `${implementation}: verified documented Docker labels, init, private sidecar routing, and opted-in multi-network launch and rollback`
    );
  } finally {
    docker(['rm', '-f', name]);
    docker(['network', 'rm', network]);
  }
}
