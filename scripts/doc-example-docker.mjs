import assert from 'node:assert/strict';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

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
