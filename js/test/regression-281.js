import { describe, it, expect } from 'bun:test';
import { spawnSync } from 'node:child_process';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { formatKeptReason } from '../src/lib/detached-finalize.js';
import { resolveExitReason } from '../src/lib/exit-reason.js';
import { buildResumePlan, ResumeMode } from '../src/lib/execution-resume.js';
import { preflightSnapshot } from '../src/lib/docker-snapshot-safety.js';
import { canRunLinuxDockerImages } from '../src/lib/isolation.js';
import contracts from '../../parity/fixtures/contracts.json';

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
const multiplexer = contracts['command-stream'].multiplexers;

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
      for (const setting of ['0', '1']) {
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
          {
            encoding: 'utf8',
            env: { ...process.env, START_USE_COMMAND_STREAM: setting },
          }
        );
        assert.equal(result.status, 0, result.stdout + result.stderr);
      }
    },
    30000
  );
  for (const [mode, enabled, args, script, screenBinary, launch] of [
    ['direct', true, [], app],
    ['screen', hasScreen(screen), ['-i', 'screen'], app, screen],
    [
      'screen with redirected stderr',
      hasScreen(screen),
      ['-i', 'screen'],
      app,
      screen,
    ],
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
  ].flatMap(([mode, enabled, args, script, screenBinary]) => {
    let launches = multiplexer.cases.slice(0, 1);
    if (mode === 'screen with redirected stderr') {
      launches = multiplexer.cases.filter(({ options }) => options.length > 0);
    } else if (multiplexer.backends.includes(args[1])) {
      launches = multiplexer.cases;
    }
    return launches.map((launch) => [
      mode,
      enabled,
      args,
      script,
      screenBinary,
      launch,
    ]);
  })) {
    const backend = args[1];
    const selector = launch.options.length ? 'flag' : 'environment variable';
    const suffix = launch.selected
      ? ` with the command-stream ${selector}`
      : '';
    it.skipIf(!python || !enabled)(
      `preserves the live viewport, input and final frame in ${mode}${suffix}`,
      () => {
        // Keep Screen and tmux socket paths below the Unix socket length limit.
        const root = fs.mkdtempSync('/tmp/start-pty-');
        const transcript = path.join(root, 'transcript.log');
        const redirected = mode === 'screen with redirected stderr';
        const stderrLog = path.join(root, 'stderr.log');
        const launcher = redirected
          ? [
              'sh',
              '-c',
              'log=$1; shift; exec "$@" 2>"$log"',
              'start',
              stderrLog,
            ]
          : [];
        const env = {
          ...process.env,
          START_APP_FOLDER: path.join(root, 'app'),
          START_LOG_DIR: path.join(root, 'logs'),
          START_DISABLE_AUTO_ISSUE: '1',
          START_DISABLE_LOG_UPLOAD: '1',
          START_DEBUG: multiplexer.backends.includes(backend) ? '1' : '0',
          START_USE_COMMAND_STREAM: launch.environment,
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
              ...launcher,
              process.execPath,
              cli,
              ...launch.options,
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
              redirected && fs.existsSync(stderrLog)
                ? fs.readFileSync(stderrLog, 'utf8')
                : '',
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
          if (multiplexer.backends.includes(backend)) {
            assert.equal(
              fs
                .readFileSync(redirected ? stderrLog : transcript, 'utf8')
                .includes(`${multiplexer.diagnosticPrefix}${backend}`),
              launch.selected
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

for (const backend of multiplexer.backends) {
  const found =
    backend === 'screen' ? hasScreen(screen) : available('tmux', '-V');
  it.skipIf(!found)(
    `runs attached ${backend} without a caller terminal in both launch modes`,
    () => {
      const root = fs.mkdtempSync('/tmp/start-mux-headless-');
      const cli = path.resolve(import.meta.dirname, '../src/bin/cli.js');
      const { TMUX: _tmux, STY: _sty, ...host } = process.env;
      const env = {
        ...host,
        START_APP_FOLDER: path.join(root, 'app'),
        START_LOG_DIR: path.join(root, 'logs'),
        START_TEMP_ROOT: path.join(root, 'temp'),
        START_DISABLE_AUTO_ISSUE: '1',
        START_DISABLE_LOG_UPLOAD: '1',
        START_DEBUG: '1',
        SCREENDIR: path.join(root, 'screen-sockets'),
        TMUX_TMPDIR: root,
      };
      fs.mkdirSync(env.SCREENDIR, { mode: 0o700 });
      try {
        for (const { options, environment, selected } of multiplexer.cases) {
          const { status, stdout, stderr } = spawnSync(
            process.execPath,
            [
              cli,
              ...options,
              '-i',
              backend,
              '--attached',
              '--',
              multiplexer.script,
            ],
            {
              encoding: 'utf8',
              env: { ...env, START_USE_COMMAND_STREAM: environment },
            }
          );
          assert.equal(status, multiplexer.exitCode, stdout + stderr);
          assert.equal(
            stderr.includes(`${multiplexer.diagnosticPrefix}${backend}`),
            selected
          );
          assert.ok(stdout.split(/\r?\n/).includes(multiplexer.output));
          const [, log] = stdout.match(/^│ log +(.+)$/m);
          assert.ok(
            fs
              .readFileSync(log, 'utf8')
              .split(/\r?\n/)
              .includes(multiplexer.output)
          );
        }
      } finally {
        if (backend === 'tmux') {
          spawnSync('tmux', ['kill-server'], { env, stdio: 'ignore' });
        }
        fs.rmSync(root, { recursive: true, force: true });
      }
    },
    15000
  );
}
