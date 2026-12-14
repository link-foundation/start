// Verify the Docker recovery startup limit after a real main-process OOM.
// Run with Bun and a Linux Docker daemon that supports container memory caps.
// Each run has one 64 MiB read under a 32 MiB cap, then one 64 MiB-cap restart.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { removeStateFolder } from '../issue-236/state-folder.mjs';

const [edition = 'js', rustBinary = 'rust/target/release/start'] =
  process.argv.slice(2);
assert.ok(['js', 'rust'].includes(edition));
const root = resolve(import.meta.dir, '../..');
const state = mkdtempSync(join(tmpdir(), 'start-oom-191-'));
const env = {
  ...Object.fromEntries(
    Object.entries(process.env).filter(([key]) => !key.startsWith('START_'))
  ),
  XDG_CONFIG_HOME: join(state, 'config'),
  START_APP_FOLDER: state,
  START_DISABLE_AUTO_ISSUE: '1',
  START_DISABLE_LOG_UPLOAD: '1',
  START_DISABLE_SUBSTITUTIONS: '1',
  START_LOG_DIR: join(state, 'logs'),
  START_SHADOW_MODE: '0',
};
const initialLimit = 32 * 1024 ** 2;
const resumedLimit = 64 * 1024 ** 2;
const workload = [
  'set -eu',
  'if [ -r /sys/fs/cgroup/memory.max ]; then',
  '  read -r cap < /sys/fs/cgroup/memory.max',
  'else',
  '  read -r cap < /sys/fs/cgroup/memory/memory.limit_in_bytes',
  'fi',
  'if [ -e /tmp/oom-probe-checkpoint ]; then',
  '  printf "recovery cap at startup: %s\\n" "$cap"',
  `  test "$cap" = ${resumedLimit}`,
  '  exit 0',
  'fi',
  `test "$cap" = ${initialLimit}`,
  'printf "initial cap at startup: %s\\n" "$cap"',
  'touch /tmp/oom-probe-checkpoint',
  'sleep 2',
  'exec dd if=/dev/zero of=/dev/null bs=64M count=1',
].join('\n');

function run(program, argv, allowFailure = false) {
  const result = spawnSync(program, argv, { cwd: root, env, encoding: 'utf8' });
  assert.ifError(result.error);
  if (!allowFailure) {
    assert.equal(result.status, 0, `${result.stdout}\n${result.stderr}`);
  }
  return result.stdout.trim();
}

function cli(argv) {
  return edition === 'rust'
    ? run(resolve(rustBinary), argv)
    : run(process.execPath, [join(root, 'js/src/bin/cli.js'), ...argv]);
}

function status(id) {
  return JSON.parse(cli(['--status', id, '--output-format', 'json']));
}

async function verifyRecovery(attempt) {
  const session = `start-oom-191-${process.pid}-${attempt}`;
  const inspect = (template) =>
    run('docker', ['inspect', '-f', template, session]);
  const since = new Date();
  try {
    cli([
      '--isolated',
      'docker',
      '--detached',
      '--image',
      'alpine:3.23',
      '--keep-container',
      '--session',
      session,
      '--network',
      'none',
      '--pids-limit',
      '16',
      '--memory',
      '32m',
      '--memory-swap',
      '32m',
      '--on-kill-resume',
      '1',
      '--on-kill-resume-memory',
      '64m',
      '--',
      'sh',
      '-c',
      workload,
    ]);
    const initial = status(session);
    const container = inspect('{{.Id}}');
    let result;
    for (let poll = 0; poll < 75; poll++) {
      result = status(initial.uuid);
      if (
        result.status === 'executed' &&
        result.options.recoveryAttempts === 1
      ) {
        break;
      }
      await Bun.sleep(200);
    }

    const log = readFileSync(initial.logPath, 'utf8');
    console.log(log.trim());
    assert.equal(result.status, 'executed');
    assert.equal(result.options.recoveryAttempts, 1);
    const history = result.options.recoveryHistory[0];
    // Status can reconcile the container exit before Start's detached watcher
    // has drained its output. Docker's retained log shows both startup caps.
    const containerLog = run('docker', ['logs', session]);
    console.log(containerLog);
    assert.match(containerLog, /^initial cap at startup: 33554432\r?$/m);
    const recoveryLine =
      /^Recovery memory limit: --memory=(?:32m|33554432) -> 67108864 \(64m\)\r?$/m;
    const loggedLimitUpdate = recoveryLine.test(log);
    const restartedUnderOldCap = /^recovery cap at startup: 33554432\r?$/m.test(
      containerLog
    );
    const unobservedKill =
      /^1: exit 137, oomKilled=false(?:, oomEvents=0)?(?:, oomKills=0)?, resumed at /.test(
        history
      ) && /^Exit evidence: unavailable \(/m.test(log);
    if (
      unobservedKill &&
      !loggedLimitUpdate &&
      restartedUnderOldCap &&
      result.exitCode === 1
    ) {
      const events = run('docker', [
        'events',
        '--since',
        since.toISOString(),
        '--until',
        new Date().toISOString(),
        '--filter',
        `container=${container}`,
        '--filter',
        'event=oom',
        '--format',
        '{{.Time}}',
      ]);
      if (!events) {
        console.log(
          `Docker had no OOM event for attempt ${attempt}. ${history}`
        );
        const daemon = run(
          'docker',
          [
            'info',
            '--format',
            'Docker {{.ServerVersion}}; cgroup driver {{.CgroupDriver}} v{{.CgroupVersion}}; containerd {{.ContainerdCommit.ID}}',
          ],
          true
        );
        if (daemon) console.log(daemon);
        return false;
      }
      console.log(
        `Docker reported OOM events for attempt ${attempt}: ${events}`
      );
    }

    assert.match(history, /exit 137, oomKilled=true/);
    assert.match(log, recoveryLine, 'recovery logged the old and new caps');
    assert.match(containerLog, /^recovery cap at startup: 67108864\r?$/m);
    assert.equal(result.exitCode, 0);
    assert.equal(result.logPath, initial.logPath);
    assert.equal(result.options.resourceLimitSpecs.memory, '64m');
    assert.equal(result.options.resolvedLimits.memory, resumedLimit);
    assert.equal(result.options.resolvedLimits.memorySwap, resumedLimit);
    assert.equal(inspect('{{.Id}}'), container);
    assert.equal(
      inspect('{{.HostConfig.Memory}} {{.HostConfig.MemorySwap}}'),
      `${resumedLimit} ${resumedLimit}`
    );
    console.log(
      `${edition}: recovered from OOM with the new cap at startup and in status`
    );
    return true;
  } finally {
    run('docker', ['rm', '-f', session], true);
  }
}

try {
  // The daemon may omit the terminal oom event after destroying the cgroup.
  let verified = false;
  for (let attempt = 1; attempt <= 3 && !verified; attempt++) {
    verified = await verifyRecovery(attempt);
  }
  assert.ok(
    verified,
    'Docker never provided enough fresh evidence for an OOM recovery'
  );
} finally {
  removeStateFolder(state, { timeoutMs: 10000 });
}
