import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { basename, delimiter, join } from 'node:path';

function dockerRunner(context) {
  const docker = (argv) =>
    spawnSync('docker', argv, { ...context, encoding: 'utf8' });
  const execute = (argv) => {
    const result = docker(argv);
    assert.ifError(result.error);
    assert.equal(result.status, 0, result.stderr);
    return result.stdout.trim();
  };
  return { docker, execute };
}

export function verifyDockerCliArguments({
  implementation,
  context,
  run,
  assertReference,
}) {
  const image = 'konard/hive-mind-dind:latest';
  const ghMount = '~/.config/gh:/root/.config/gh';
  const claudeMount = '~/.claude:/root/.claude';
  const issue = 'https://github.com/example/project/issues/1';
  const credentials = ['-i', 'docker', '--image', image];
  const privileged = [...credentials, '--privileged', '--', 'solve'];
  for (const text of [
    `$ ${credentials.join(' ')} \\\n    -v ${ghMount} \\\n    -v ${claudeMount} \\\n    -e GH_TOKEN -- gh repo list`,
    `$ ${privileged.join(' ')} "$ISSUE_URL"`,
  ]) {
    assertReference({ file: 'README.md', text });
  }

  const tools = join(context.cwd, 'docker-tools');
  const sandboxHome = join(context.cwd, 'docker-home');
  const capture = join(tools, 'argv');
  const token = 'example-gh-token';
  mkdirSync(tools);
  mkdirSync(sandboxHome);
  writeFileSync(
    join(tools, 'docker'),
    [
      '#!/bin/sh',
      'set -eu',
      'case "$1" in',
      '  run)',
      `    test "$GH_TOKEN" = '${token}'`,
      '    printf "%s\\0" "$@" > "$DOCKER_FIXTURE_CAPTURE"',
      '    echo documented-docker-client-called ;;',
      '  info|rm) exit 0 ;;',
      `  image) test "$2" = inspect && test "$3" = '${image}' ;;`,
      '  *) exit 1 ;;',
      'esac',
      '',
    ].join('\n'),
    { mode: 0o755 }
  );
  const scoped = {
    ...context,
    env: {
      ...context.env,
      HOME: sandboxHome,
      PATH: [tools, context.env.PATH].join(delimiter),
      GH_TOKEN: token,
      DOCKER_FIXTURE_CAPTURE: capture,
    },
  };
  const invoke = (args) => {
    const output = run(args, scoped);
    const raw = readFileSync(capture, 'utf8');
    assert.match(output, /^documented-docker-client-called\r?$/m);
    assert.ok(!output.includes(token));
    assert.ok(!raw.includes(token));
    return raw.split('\0').slice(0, -1);
  };
  const mounts = [ghMount, claudeMount].map((mount) =>
    mount.replace('~', sandboxHome)
  );
  let args = invoke([
    ...credentials,
    '-v',
    mounts[0],
    '-v',
    mounts[1],
    '-e',
    'GH_TOKEN',
    '--',
    'gh',
    'repo',
    'list',
  ]);
  assert.deepEqual(
    args.filter((_, index) => args[index - 1] === '-v'),
    mounts
  );
  assert.deepEqual(
    args.filter(
      (arg, index) => args[index - 1] === '-e' && /^GH_TOKEN(?:=|$)/.test(arg)
    ),
    ['GH_TOKEN']
  );
  assert.ok(args.includes(image));
  assert.equal(args.at(-1), 'gh repo list');
  args = invoke([...privileged, issue]);
  assert.ok(args.includes('--privileged'));
  assert.ok(args.includes(image));
  assert.equal(args.at(-1), `solve ${issue}`);
  console.log(
    `${implementation}: verified documented Docker credential and privileged arguments with a local client fixture`
  );
}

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
  const { docker, execute } = dockerRunner(context);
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

export async function verifyDockerRecovery({
  implementation,
  context,
  run,
  assertReference,
}) {
  const command = 'agent --resume-from-checkpoint';
  const delay = '30-90';
  for (const text of [
    `$ --isolated docker --detached --on-kill-resume 2 \\\n    --recovery-command '${command}' -- agent --task build`,
    `$ --isolated docker --detached --on-kill-resume 3 --on-kill-resume-delay ${delay} -- cargo test`,
  ]) {
    assertReference({ file: 'README.md', text });
  }

  const fixture = join(context.cwd, 'recovery-tools');
  mkdirSync(fixture);
  writeFileSync(
    join(fixture, 'agent'),
    [
      '#!/bin/sh',
      'set -eu',
      'if [ "$*" = "--resume-from-checkpoint" ]; then',
      '  echo "recovered attempt $START_COMMAND_RECOVERY_ATTEMPT: $(cat /tmp/checkpoint)"',
      '  exit 0',
      'fi',
      'test "$*" = "--task build"',
      'echo original-work > /tmp/checkpoint',
      'echo checkpoint-ready',
      'exec sleep 75',
      '',
    ].join('\n'),
    { mode: 0o755 }
  );
  writeFileSync(
    join(fixture, 'cargo'),
    '#!/bin/sh\nset -eu\ntest "$*" = test\necho cargo-ready\nexec sleep 75\n',
    { mode: 0o755 }
  );

  const { docker, execute } = dockerRunner(context);
  const baseArgs = [
    '--isolated',
    'docker',
    '--detached',
    '--image',
    'alpine:3.23',
    '--keep-container',
    '--volume',
    `${fixture}:/recovery-tools:ro`,
    '--env',
    'PATH=/recovery-tools:/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin',
  ];
  const baseName = `${basename(context.cwd)}-recovery`.toLowerCase();
  const recordFor = (id) =>
    JSON.parse(run(['--status', id, '--output-format', 'json']));
  const waitFor = async (probe, pattern, description) => {
    let output;
    for (let attempt = 0; attempt < 75; attempt++) {
      output = probe();
      if (pattern.test(output)) {
        return;
      }
      await Bun.sleep(200);
    }
    assert.match(output, pattern, `${description}\n${output}`);
  };
  const inspect = (name, value) => execute(['inspect', '-f', value, name]);

  try {
    run([
      ...baseArgs,
      '--session',
      baseName,
      '--on-kill-resume',
      '2',
      '--recovery-command',
      command,
      '--',
      'agent',
      '--task',
      'build',
    ]);
    const before = recordFor(baseName);
    const container = inspect(baseName, '{{.Id}}');
    const log = () => readFileSync(before.logPath, 'utf8');
    await waitFor(log, /^checkpoint-ready\r?$/m, 'checkpoint creation');
    execute(['kill', baseName]);
    await waitFor(
      log,
      /^recovered attempt 1: original-work\r?$/m,
      'checkpoint recovery'
    );
    await waitFor(
      () => String(recordFor(before.uuid).status),
      /^executed$/,
      'recovery finalization'
    );
    const after = recordFor(before.uuid);
    assert.equal(after.logPath, before.logPath);
    assert.equal(after.exitCode, 0);
    assert.equal(after.options.onKillResume, 2);
    assert.equal(after.options.recoveryCommand, command);
    assert.equal(after.options.recoveryAttempts, 1);
    assert.equal(after.options.recoveryHistory.length, 1);
    assert.match(after.options.recoveryHistory[0], /exit 137, oomKilled=false/);
    assert.equal(inspect(baseName, '{{.Id}}'), container);
    const announcement = log().match(/^\[Recovery 1\/2\].*exit 137.*$/m);
    assert.ok(announcement, log());
    console.log(announcement[0]);
    console.log(
      `${implementation}: verified same-container checkpoint recovery after exit 137`
    );
  } finally {
    docker(['rm', '-f', baseName]);
  }

  const delayedName = `${baseName}-delayed`;
  try {
    run([
      ...baseArgs,
      '--session',
      delayedName,
      '--on-kill-resume',
      '3',
      '--on-kill-resume-delay',
      delay,
      '--',
      'cargo',
      'test',
    ]);
    const before = recordFor(delayedName);
    const log = () => readFileSync(before.logPath, 'utf8');
    await waitFor(log, /^cargo-ready\r?$/m, 'delayed recovery command');
    execute(['kill', delayedName]);
    await waitFor(
      log,
      /\[Recovery 1\/3\].*after a [\d.]+s delay/,
      'recovery delay announcement'
    );
    const announcement = log().match(
      /^\[Recovery 1\/3\].*after a ([\d.]+)s delay.*$/m
    );
    assert.ok(announcement, log());
    const seconds = Number(announcement[1]);
    assert.ok(seconds >= 30 && seconds <= 90, announcement[0]);
    console.log(announcement[0]);
    run(['--stop', before.uuid]);
    await waitFor(
      log,
      /stopped on request during the delay/,
      'recovery cancellation'
    );
    await waitFor(
      () => String(recordFor(before.uuid).status),
      /^executed$/,
      'cancellation finalization'
    );
    const after = recordFor(before.uuid);
    assert.equal(after.exitCode, 137);
    assert.equal(after.options.recoveryAttempts ?? 0, 0);
    assert.equal(inspect(delayedName, '{{.State.Running}}'), 'false');
    assert.equal(log().match(/^cargo-ready\r?$/gm).length, 1);
    console.log(
      `${implementation}: verified 30–90 second recovery delay and deliberate stop cancellation`
    );
  } finally {
    docker(['rm', '-f', delayedName]);
  }
}

export function verifyDockerPercentages({
  implementation,
  context,
  run,
  assertReference,
}) {
  const memorySpec = '90%-100%';
  const cpuSpec = '50%';
  const updatedMemorySpec = '128m';
  const name = 'my-session';
  for (const text of [
    `$ -i docker -d --memory '${memorySpec}' --cpus '${cpuSpec}' --cpu-penalty -- my-task`,
    `$ --resume ${name} --memory ${updatedMemorySpec}`,
  ]) {
    assertReference({ file: 'README.md', text });
  }
  const containerName = `${basename(context.cwd)}-${name}`.toLowerCase();
  const { docker, execute } = dockerRunner(context);
  const inspect = (value) => execute(['inspect', '-f', value, containerName]);
  const hostConfig = () => JSON.parse(inspect('{{json .HostConfig}}'));
  const recordFor = (id) =>
    JSON.parse(run(['--status', id, '--output-format', 'json']));
  const assertLimitSpecs = (specs, memory) => {
    assert.equal(specs.memory, memory);
    assert.equal(specs.cpus, cpuSpec);
    assert.equal(specs.memoryReservation ?? null, null);
    assert.equal(specs.memorySwap ?? null, null);
  };

  try {
    run([
      '-i',
      'docker',
      '-d',
      '--session',
      containerName,
      '--image',
      'alpine:3.23',
      '--keep-container',
      '--memory',
      memorySpec,
      '--cpus',
      cpuSpec,
      '--cpu-penalty',
      '--',
      'sleep',
      '45',
    ]);
    const before = recordFor(containerName);
    const container = inspect('{{.Id}}');
    const {
      Memory: memory,
      MemorySwap: memorySwap,
      NanoCpus: nanoCpus,
    } = hostConfig();
    const [totalMemory, totalCpus] = execute([
      'info',
      '--format',
      '{{.MemTotal}} {{.NCPU}}',
    ])
      .split(' ')
      .map(Number);
    assert.ok(memory >= Math.floor(totalMemory * 0.9) && memory <= totalMemory);
    assert.equal(memorySwap, memory);
    assert.equal(nanoCpus, totalCpus * 500_000_000);
    assertLimitSpecs(before.options.resourceLimitSpecs, memorySpec);
    assert.equal(before.options.resolvedLimits.memory, memory);
    assert.equal(before.options.resolvedLimits.cpus, totalCpus / 2);
    assert.ok(before.options.cpuPenaltyConfig);

    run(['--stop', before.uuid, '--stop-timeout', '1']);
    assert.match(run(['--resume', before.uuid]), /^ {2}mode docker-start$/m);
    const resumed = recordFor(before.uuid);
    assert.equal(inspect('{{.Id}}'), container);
    assert.equal(hostConfig().Memory, memory);
    assert.equal(hostConfig().NanoCpus, nanoCpus);
    assert.deepEqual(
      resumed.options.resourceLimitSpecs,
      before.options.resourceLimitSpecs
    );
    assert.deepEqual(
      resumed.options.resolvedLimits,
      before.options.resolvedLimits
    );
    run(['--stop', before.uuid, '--stop-timeout', '1']);
    run(['--resume', containerName, '--memory', updatedMemorySpec]);
    const updated = recordFor(before.uuid);
    const newMemory = 128 * 1024 * 1024;
    const updatedConfig = hostConfig();
    assert.equal(inspect('{{.Id}}'), container);
    assert.equal(updatedConfig.Memory, newMemory);
    assert.equal(updatedConfig.MemorySwap, newMemory);
    assert.equal(updatedConfig.NanoCpus, nanoCpus);
    assertLimitSpecs(updated.options.resourceLimitSpecs, updatedMemorySpec);
    assert.equal(updated.options.resolvedLimits.memory, newMemory);
    assert.equal(updated.options.resolvedLimits.memorySwap, newMemory);
    run(['--stop', before.uuid, '--stop-timeout', '1']);
    console.log(
      `${implementation}: verified documented Docker percentages, CPU penalty opt-in, and preserved and overridden limits on resume`
    );
  } finally {
    docker(['rm', '-f', containerName]);
  }
}
