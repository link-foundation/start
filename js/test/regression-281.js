import { describe, it, expect } from 'bun:test';
import { spawnSync } from 'node:child_process';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { formatKeptReason } from '../src/lib/detached-finalize.js';
import { resolveExitReason } from '../src/lib/exit-reason.js';
import { buildResumePlan, ResumeMode } from '../src/lib/execution-resume.js';
import { preflightSnapshot } from '../src/lib/docker-snapshot-safety.js';
import { canRunLinuxDockerImages } from '../src/lib/isolation.js';

const experiment = path.resolve(
  import.meta.dirname,
  '../../experiments/issue-280'
);
const available = (command, arg) => spawnSync(command, [arg]).status === 0;
const screen = Bun.which('screen');
const appleScreen = '/usr/bin/screen';
const hasScreen = (binary) => {
  if (!binary) {
    return false;
  }
  const version = spawnSync(binary, ['-v'], { encoding: 'utf8' });
  return /Screen version/i.test(`${version.stdout}${version.stderr}`);
};
const python =
  process.platform !== 'win32' && available('python3', '--version');

describe('issues #277–279: resume and exit evidence', () => {
  it('only uses a snapshot when the operation requires it', () => {
    const record = {
      uuid: 'demo',
      command: 'echo first',
      options: {
        isolated: 'docker',
        isolationMode: 'detached',
        sessionName: 'demo-session',
        commandHandoff: true,
        env: ['FROM_HOST'],
        envFiles: ['/worker.env'],
      },
    };
    const stopped = { state: 'stopped', alive: false };
    for (const command of [null, 'echo second']) {
      expect(buildResumePlan(record, command, stopped, null).mode).toBe(
        ResumeMode.DOCKER_START
      );
    }
    record.options.forceSnapshot = true;
    expect(buildResumePlan(record, null, stopped, null).mode).toBe(
      ResumeMode.DOCKER_SNAPSHOT
    );
  });

  it('reports the invisible daemon path when a required snapshot cannot measure it', () => {
    const runner = (command, args) => ({
      success: true,
      stdout: args[0] === 'info' ? '{"DockerRootDir":"/daemon-data"}\n' : '0\n',
    });
    const error = Object.assign(new Error('permission denied'), {
      code: 'EACCES',
    });
    expect(() =>
      preflightSnapshot('demo', runner, {
        freeBytes: () => {
          throw error;
        },
        sizeHint: 0,
      })
    ).toThrow(/daemon.*root.*not visible.*client/i);
  });

  it('uses the same outcome for a kept container and its stopped execution', () => {
    const first = '2026-12-09T15:24:39.000Z';
    const stopRequestedAt = '2026-12-09T18:00:14.870Z';
    const finishedAt = '2026-12-09T18:00:25.123Z';
    const firstSecond = Date.parse(first) / 1000;
    const finalSecond = Math.floor(Date.parse(finishedAt) / 1000);
    const reason = formatKeptReason({
      exitCode: 137,
      oomKilled: true,
      sample: `104857600 100663296 1 1 ${firstSecond} ${finalSecond} ${firstSecond}`,
      stopRequestedAt,
      finishedAt,
    });
    expect(reason).toContain('stopped by request (SIGKILL)');
    expect(reason).toContain(
      'container-wide, sticky flag without exit-time attribution'
    );
    expect(reason).toContain(`first observed at ${first}`);
    const evidence = {
      exitCode: 137,
      oomKilled: true,
      stopRequestedAt,
      finishedAt,
    };
    expect(
      resolveExitReason({ ...evidence, exitEvidence: { mainOom: true } })
    ).toBe('memory-exhaustion (cgroup-oom-killer)');
    expect(
      resolveExitReason({ ...evidence, exitEvidence: { daemonRestart: true } })
    ).toBe('killed (docker daemon restart)');
    expect(
      resolveExitReason({
        ...evidence,
        stopRequestedAt: '2026-12-09T18:00:26.000Z',
      })
    ).toBe('signal (SIGKILL; cause unknown)');
    expect(resolveExitReason({ ...evidence, exitCode: 143 })).toBe(
      'stopped by request (SIGTERM)'
    );
  });
});

describe('issue #280: interactive command in a real caller terminal', () => {
  const cli = path.resolve(import.meta.dirname, '../src/bin/cli.js');
  const app = path.join(experiment, 'tui.sh');
  it.skipIf(!python || !available('tmux', '-V'))(
    'starts a detached tmux command once after losing the first server connection',
    () => {
      const fixture = path.join(experiment, 'tmux_startup_race.py');
      const result = spawnSync(
        'python3',
        [
          '-B',
          fixture,
          '--expect-log',
          process.execPath,
          cli,
          '-i',
          'tmux',
          '--detached',
          '--keep-alive',
          '--session',
          'startup-probe',
          '--',
        ],
        { encoding: 'utf8' }
      );
      assert.equal(result.status, 0, result.stdout + result.stderr);
    },
    30000
  );
  for (const [mode, enabled, args, script, screenBinary] of [
    ['direct', true, [], app],
    ['screen', hasScreen(screen), ['-i', 'screen'], app, screen],
    [
      'macOS system Screen',
      process.platform === 'darwin' &&
        screen !== appleScreen &&
        hasScreen(appleScreen),
      ['-i', 'screen'],
      app,
      appleScreen,
    ],
    ['tmux', available('tmux', '-V'), ['-i', 'tmux'], app],
    [
      'docker',
      python && canRunLinuxDockerImages(),
      [
        '-i',
        'docker',
        '--image',
        'alpine:3.23',
        '--always-cleanup-container',
        '--volume',
        `${experiment}:/fixture:ro`,
      ],
      '/fixture/tui.sh',
    ],
  ]) {
    it.skipIf(!python || !enabled)(
      `preserves the live viewport, input and final frame in ${mode}`,
      () => {
        // Keep Screen and tmux socket paths below the Unix socket length limit.
        const root = fs.mkdtempSync('/tmp/start-pty-');
        const transcript = path.join(root, 'transcript.log');
        const env = {
          ...process.env,
          START_APP_FOLDER: path.join(root, 'app'),
          START_LOG_DIR: path.join(root, 'logs'),
          START_DISABLE_AUTO_ISSUE: '1',
          START_DISABLE_LOG_UPLOAD: '1',
          TMUX_TMPDIR: root,
          SCREENDIR: path.join(root, 'screen-sockets'),
        };
        delete env.TMUX;
        delete env.STY;
        fs.mkdirSync(env.SCREENDIR, { mode: 0o700 });
        try {
          if (mode === 'tmux' || screenBinary) {
            env.PATH = `${root}${path.delimiter}${env.PATH}`;
          }
          if (mode === 'tmux') {
            fs.symlinkSync(
              path.join(experiment, 'tmux-delayed-cat.py'),
              path.join(root, 'cat')
            );
          }
          if (screenBinary) {
            env.START_TEST_SCREEN = screenBinary;
            fs.symlinkSync(
              path.join(experiment, 'screen-exit-mode.sh'),
              path.join(root, 'screen')
            );
          }
          const result = spawnSync(
            'python3',
            [
              '-B',
              path.join(experiment, 'probe.py'),
              ...(mode === 'docker' ? ['--delay-docker-resize'] : []),
              '--transcript',
              transcript,
              '--',
              process.execPath,
              cli,
              ...args,
              '--',
              'env',
              'sh',
              script,
            ],
            { encoding: 'utf8', env }
          );
          assert.equal(
            result.status,
            0,
            [
              `${mode}: status ${result.status}, signal ${result.signal}`,
              result.error?.stack,
              result.stdout,
              result.stderr,
              fs.existsSync(transcript)
                ? fs.readFileSync(transcript, 'utf8').slice(-4000)
                : '',
            ].join('\n')
          );
          if (screenBinary) {
            assert.match(
              fs.readFileSync(transcript, 'utf8'),
              /Screen test client changed terminal mode/
            );
          }
        } finally {
          if (mode === 'tmux') {
            spawnSync('tmux', ['kill-server'], { env });
          }
          fs.rmSync(root, { recursive: true, force: true });
        }
      },
      35000
    );
  }
});

it.skipIf(!available('tmux', '-V'))(
  'waits for attached tmux output and exit status without a caller terminal',
  () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'start-tmux-headless-'));
    const cli = path.resolve(import.meta.dirname, '../src/bin/cli.js');
    const { TMUX: _tmux, ...host } = process.env;
    const env = {
      ...host,
      START_APP_FOLDER: path.join(root, 'app'),
      START_LOG_DIR: path.join(root, 'logs'),
      START_DISABLE_AUTO_ISSUE: '1',
      START_DISABLE_LOG_UPLOAD: '1',
      TMUX_TMPDIR: root,
    };
    try {
      const { status, stdout, stderr } = spawnSync(
        process.execPath,
        [
          cli,
          '-i',
          'tmux',
          '--',
          'test -t 1 || exit 13; echo headless-tmux-child; exit 7',
        ],
        { encoding: 'utf8', env }
      );
      assert.equal(status, 7, stdout + stderr);
      assert.match(stdout, /^headless-tmux-child\r?$/m);
      const [, log] = stdout.match(/^│ log +(.+)$/m);
      assert.match(fs.readFileSync(log, 'utf8'), /^headless-tmux-child\r?$/m);
    } finally {
      spawnSync('tmux', ['kill-server'], { env, stdio: 'ignore' });
      fs.rmSync(root, { recursive: true, force: true });
    }
  }
);
