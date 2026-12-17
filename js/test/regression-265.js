/**
 * Issue #265: `--stop` on a docker execution used Docker's default 10 s grace
 * period, so a graceful-shutdown handler that needs longer was SIGKILLed
 * (exit 137) before it could finish. The grace period is now configurable:
 *
 *   $ --stop <uuid> --stop-timeout <s>                  -> docker stop -t <s>
 *   $ --isolated docker --stop-timeout <s> -- <command> -> docker run --stop-timeout <s>
 *   START_DOCKER_STOP_TIMEOUT=<s>                       -> default for both
 *
 * and the stop message says how long the container has before SIGKILL.
 */
// Own snapshot lock even without the bunfig.toml preload (issue #234).
import './setup/private-snapshot-lock.js';
import { describe, it, expect } from 'bun:test';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { parseArgs } from '../src/lib/args-parser.js';
import {
  DOCKER_DEFAULT_STOP_TIMEOUT,
  DOCKER_STOP_TIMEOUT_ENV,
  resolveStopTimeout,
  validate as validateStopTimeout,
} from '../src/lib/docker-stop-timeout.js';
import {
  buildDockerRuntimeArgs,
  buildDockerRuntimeStatusLines,
  buildDockerRuntimeMetadata,
} from '../src/lib/docker-runtime-args.js';
import {
  ControlAction,
  controlExecution,
  getControlCommand,
} from '../src/lib/execution-control.js';
import {
  ExecutionRecord,
  ExecutionStatus,
  ExecutionStore,
} from '../src/lib/execution-store.js';
import {
  buildLaunchOptions,
  buildResumePlan,
} from '../src/lib/execution-resume.js';
import { SessionState } from '../src/lib/session-probe.js';
import { buildNextLevelCommand } from '../src/lib/command-builder.js';
import { canRunLinuxDockerImages } from '../src/lib/isolation.js';

const CLI = path.join(import.meta.dirname, '../src/bin/cli.js');
const IMAGE = 'alpine:3.23';

function parse(args, env = {}) {
  const saved = process.env[DOCKER_STOP_TIMEOUT_ENV];
  if (env[DOCKER_STOP_TIMEOUT_ENV] === undefined) {
    delete process.env[DOCKER_STOP_TIMEOUT_ENV];
  } else {
    process.env[DOCKER_STOP_TIMEOUT_ENV] = env[DOCKER_STOP_TIMEOUT_ENV];
  }
  try {
    return parseArgs(args).wrapperOptions;
  } finally {
    if (saved === undefined) {
      delete process.env[DOCKER_STOP_TIMEOUT_ENV];
    } else {
      process.env[DOCKER_STOP_TIMEOUT_ENV] = saved;
    }
  }
}

const UUID = '26500000-0000-4000-8000-000000000265';

function makeRecord(options = {}) {
  return new ExecutionRecord({
    uuid: UUID,
    command: 'npm test',
    pid: 4242,
    logPath: '/tmp/session-265.log',
    status: ExecutionStatus.EXECUTING,
    options: {
      isolated: 'docker',
      isolationMode: 'detached',
      sessionName: 'box',
      image: 'ubuntu:24.04',
      ...options,
    },
  });
}

describe('issue #265: parsing --stop-timeout', () => {
  it('accepts both flag forms with --stop', () => {
    expect(parse(['--stop', UUID, '--stop-timeout', '120']).stopTimeout).toBe(
      120
    );
    expect(parse(['--stop', UUID, '--stop-timeout=0']).stopTimeout).toBe(0);
  });

  it('accepts the flag on a docker launch, also in a stack', () => {
    expect(
      parse(['--isolated', 'docker', '--stop-timeout', '30', '--', 'ls'])
        .stopTimeout
    ).toBe(30);
    expect(
      parse([
        '--isolated',
        'screen docker',
        '--image',
        `_ ${IMAGE}`,
        '--stop-timeout=45',
        '--',
        'ls',
      ]).stopTimeout
    ).toBe(45);
  });

  it('rejects a missing, negative, fractional or textual value', () => {
    expect(() => parse(['--stop', UUID, '--stop-timeout'])).toThrow(
      /requires a number of seconds/
    );
    expect(() => parse(['--stop', UUID, '--stop-timeout', '-5'])).toThrow(
      /requires a number of seconds/
    );
    for (const value of ['1.5', 'ten', '10s', '']) {
      expect(() => parse(['--stop', UUID, `--stop-timeout=${value}`])).toThrow(
        /non-negative whole number of seconds/
      );
    }
  });

  it('rejects the flag outside --stop and docker launches', () => {
    for (const args of [
      ['--stop-timeout', '30', '--', 'ls'],
      ['--isolated', 'screen', '--stop-timeout', '30', '--', 'ls'],
      ['--terminate', UUID, '--stop-timeout', '30'],
      ['--resume', UUID, '--stop-timeout', '30'],
    ]) {
      expect(() => parse(args)).toThrow(
        /only valid with --stop or when isolation stack includes docker/
      );
    }
  });

  it('defaults a docker launch from START_DOCKER_STOP_TIMEOUT', () => {
    const env = { [DOCKER_STOP_TIMEOUT_ENV]: '90' };
    const launch = ['--isolated', 'docker', '--', 'ls'];
    expect(parse(launch, env).stopTimeout).toBe(90);
    expect(parse(launch).stopTimeout).toBeNull();
    expect(parse(launch, { [DOCKER_STOP_TIMEOUT_ENV]: '' }).stopTimeout).toBe(
      null
    );
    // The flag wins over the environment.
    expect(
      parse(['--isolated', 'docker', '--stop-timeout', '5', '--', 'ls'], env)
        .stopTimeout
    ).toBe(5);
    // Non-docker launches ignore it.
    expect(
      parse(['--isolated', 'screen', '--', 'ls'], env).stopTimeout
    ).toBeNull();
    expect(() => parse(launch, { [DOCKER_STOP_TIMEOUT_ENV]: 'soon' })).toThrow(
      /Invalid START_DOCKER_STOP_TIMEOUT value/
    );
  });

  it('validates idempotently', () => {
    const options = { isolated: 'docker', isolatedStack: ['docker'] };
    validateStopTimeout(options, { [DOCKER_STOP_TIMEOUT_ENV]: '7' });
    validateStopTimeout(options, {});
    expect(options.stopTimeout).toBe(7);
  });
});

describe('issue #265: docker run --stop-timeout at launch', () => {
  it('adds --stop-timeout to the runtime args, including 0', () => {
    const args = buildDockerRuntimeArgs({ stopTimeout: 30 });
    expect(args.join(' ')).toContain('--stop-timeout 30');
    expect(buildDockerRuntimeArgs({ stopTimeout: 0 }).join(' ')).toContain(
      '--stop-timeout 0'
    );
    expect(buildDockerRuntimeArgs({})).not.toContain('--stop-timeout');
  });

  it('shows and records the launch grace period', () => {
    expect(buildDockerRuntimeStatusLines({ stopTimeout: 30 })).toContain(
      '[Isolation] Stop timeout: 30s'
    );
    expect(buildDockerRuntimeMetadata({ stopTimeout: 30 }).stopTimeout).toBe(
      30
    );
    expect(buildDockerRuntimeMetadata({}).stopTimeout).toBeNull();
  });
});

describe('issue #265: --stop passes the grace period to docker stop', () => {
  it('passes -t for an explicit --stop-timeout and says so', () => {
    const control = getControlCommand(makeRecord(), ControlAction.STOP, {
      stopTimeout: 120,
      env: {},
    });
    expect(control.args).toEqual(['stop', '-t', '120', 'box']);
    expect(control.stopTimeout).toBe(120);
    expect(control.message).toBe(
      'Requested graceful stop for detached docker container: box (SIGTERM, SIGKILL after 120s)'
    );
  });

  it("keeps Docker's own default, and names it, when nothing is set", () => {
    const control = getControlCommand(makeRecord(), ControlAction.STOP, {
      env: {},
    });
    expect(control.args).toEqual(['stop', 'box']);
    expect(control.stopTimeout).toBe(DOCKER_DEFAULT_STOP_TIMEOUT);
    expect(control.message).toContain('(SIGTERM, SIGKILL after 10s)');
  });

  it('resolves flag, then launch value, then environment', () => {
    const env = { [DOCKER_STOP_TIMEOUT_ENV]: '60' };
    const recorded = makeRecord({ stopTimeout: 30 });
    expect(resolveStopTimeout(recorded, 5, env)).toEqual({
      seconds: 5,
      explicit: true,
    });
    expect(resolveStopTimeout(recorded, null, env)).toEqual({
      seconds: 30,
      explicit: true,
    });
    expect(resolveStopTimeout(makeRecord(), null, env)).toEqual({
      seconds: 60,
      explicit: true,
    });
    expect(
      getControlCommand(recorded, ControlAction.STOP, { env: {} }).args
    ).toEqual(['stop', '-t', '30', 'box']);
    expect(
      getControlCommand(makeRecord(), ControlAction.STOP, { env }).args
    ).toEqual(['stop', '-t', '60', 'box']);
  });

  it('reports an invalid environment value instead of stopping', () => {
    const control = getControlCommand(makeRecord(), ControlAction.STOP, {
      env: { [DOCKER_STOP_TIMEOUT_ENV]: '-1' },
    });
    expect(control.error).toMatch(/Invalid START_DOCKER_STOP_TIMEOUT value/);
  });

  it('rejects --stop-timeout for screen and tmux sessions', () => {
    for (const isolated of ['screen', 'tmux']) {
      const control = getControlCommand(
        makeRecord({ isolated, sessionName: 's' }),
        ControlAction.STOP,
        { stopTimeout: 30, env: {} }
      );
      expect(control.error).toBe(
        `--stop-timeout is only supported for detached docker executions, not ${isolated}.`
      );
    }
  });

  it('leaves --terminate (docker kill) unchanged', () => {
    const control = getControlCommand(
      makeRecord({ stopTimeout: 30 }),
      ControlAction.TERMINATE,
      { env: {} }
    );
    expect(control.args).toEqual(['kill', 'box']);
    expect(control.stopTimeout).toBeUndefined();
  });

  it('runs docker stop -t and prints the grace period', () => {
    const appFolder = fs.mkdtempSync(path.join(os.tmpdir(), 'start-265-'));
    try {
      const store = new ExecutionStore({ appFolder, useLinks: false });
      store.save(makeRecord());
      const calls = [];
      const runner = (command, args) => {
        calls.push({ command, args });
        return { success: true, stdout: '', stderr: '', status: 0 };
      };
      const result = controlExecution(store, UUID, ControlAction.STOP, runner, {
        stopTimeout: 45,
        env: {},
      });
      expect(result.success).toBe(true);
      expect(calls[0]).toEqual({
        command: 'docker',
        args: ['stop', '-t', '45', 'box'],
      });
      expect(result.output).toContain('  method DOCKER_STOP\n  stopTimeout 45');
      expect(result.output).toContain(
        'Requested graceful stop for detached docker container: box (SIGTERM, SIGKILL after 45s)'
      );
    } finally {
      fs.rmSync(appFolder, { recursive: true, force: true });
    }
  });
});

const stopped = {
  backend: 'docker',
  sessionName: 'box',
  state: SessionState.STOPPED,
  alive: false,
  containerStatus: 'exited',
};

describe('issue #265: resume and stacked launches keep the grace period', () => {
  it('relaunches with the recorded --stop-timeout', () => {
    const record = makeRecord({ stopTimeout: 30 });
    expect(buildLaunchOptions(record).stopTimeout).toBe(30);
    const plan = buildResumePlan(record, 'echo hi', stopped);
    expect(plan.steps[1].args.join(' ')).toContain('--stop-timeout 30');
  });

  it('starts records from before #265 without --stop-timeout', () => {
    const plan = buildResumePlan(makeRecord(), 'echo hi', stopped);
    expect(plan.steps[1].args).not.toContain('--stop-timeout');
  });

  it('passes --stop-timeout to the nested docker level of a stack', () => {
    const stacked = {
      isolated: 'screen',
      isolatedStack: ['screen', 'docker'],
      imageStack: [null, IMAGE],
    };
    expect(
      buildNextLevelCommand({ ...stacked, stopTimeout: 0 }, 'ls')
    ).toContain('--stop-timeout 0');
    expect(buildNextLevelCommand(stacked, 'ls')).not.toContain(
      '--stop-timeout'
    );
  });
});

const dockerReady = (() => {
  try {
    return canRunLinuxDockerImages();
  } catch {
    return false;
  }
})();

function docker(...args) {
  const r = spawnSync('docker', args, { encoding: 'utf8', timeout: 60000 });
  return { status: r.status, out: (r.stdout || '').trim(), err: r.stderr };
}

function cli(args, root, extraEnv = {}) {
  return spawnSync(process.execPath, [CLI, ...args], {
    encoding: 'utf8',
    timeout: 90000,
    env: {
      ...process.env,
      HOME: root,
      START_APP_FOLDER: path.join(root, 'app'),
      START_LOG_DIR: path.join(root, 'logs'),
      START_DISABLE_AUTO_ISSUE: '1',
      START_DISABLE_LOG_UPLOAD: '1',
      START_EXECUTION_ID: '',
      [DOCKER_STOP_TIMEOUT_ENV]: '',
      ...extraEnv,
    },
  });
}

function waitForLog(name, text, timeoutMs) {
  const end = Date.now() + timeoutMs;
  while (Date.now() < end) {
    if (docker('logs', name).out.includes(text)) {
      return true;
    }
    spawnSync('sleep', ['0.2']);
  }
  return false;
}

describe('issue #265: real docker', () => {
  it.skipIf(!dockerReady)(
    'lets a slow SIGTERM handler finish instead of SIGKILL at 10s',
    () => {
      const root = fs.mkdtempSync(path.join(os.tmpdir(), 'start-265-'));
      const name = `t265-grace-${process.pid}`;
      // The handler needs ~2s; a 1s grace period kills it, 5s does not.
      const command =
        "trap 'echo got-term; sleep 2; echo cleanup-done; exit 0' TERM; " +
        'echo ready; while true; do sleep 0.1; done';
      try {
        const launched = cli(
          [
            '--isolated',
            'docker',
            '--stop-timeout',
            '5',
            '--detached',
            '--keep-container',
            '--image',
            IMAGE,
            '--session',
            name,
            '--',
            command,
          ],
          root
        );
        expect(launched.status).toBe(0);
        expect(
          docker('inspect', '-f', '{{.Config.StopTimeout}}', name).out
        ).toBe('5');
        expect(waitForLog(name, 'ready', 30000)).toBe(true);

        // --stop uses the recorded launch value.
        const stop = cli(['--stop', name], root);
        expect(stop.status).toBe(0);
        expect(stop.stdout).toContain('stopTimeout 5');
        expect(stop.stdout).toContain('(SIGTERM, SIGKILL after 5s)');
        expect(docker('inspect', '-f', '{{.State.ExitCode}}', name).out).toBe(
          '0'
        );
        expect(docker('logs', name).out).toContain('cleanup-done');
      } finally {
        docker('rm', '-f', name);
        fs.rmSync(root, { recursive: true, force: true });
      }
    },
    120000
  );

  it.skipIf(!dockerReady)(
    'kills after a shorter --stop --stop-timeout',
    () => {
      const root = fs.mkdtempSync(path.join(os.tmpdir(), 'start-265-'));
      const name = `t265-short-${process.pid}`;
      const command =
        "trap 'echo got-term; sleep 5; echo cleanup-done; exit 0' TERM; " +
        'echo ready; while true; do sleep 0.1; done';
      try {
        const launched = cli(
          [
            '--isolated',
            'docker',
            '--detached',
            '--keep-container',
            '--image',
            IMAGE,
            '--session',
            name,
            '--',
            command,
          ],
          root
        );
        expect(launched.status).toBe(0);
        expect(waitForLog(name, 'ready', 30000)).toBe(true);
        const started = Date.now();
        const stop = cli(['--stop', name, '--stop-timeout', '1'], root);
        const elapsed = Date.now() - started;
        expect(stop.status).toBe(0);
        expect(stop.stdout).toContain('(SIGTERM, SIGKILL after 1s)');
        // Well under Docker's 10s default.
        expect(elapsed).toBeLessThan(8000);
        expect(docker('inspect', '-f', '{{.State.ExitCode}}', name).out).toBe(
          '137'
        );
        expect(docker('logs', name).out).not.toContain('cleanup-done');
        const store = new ExecutionStore({ appFolder: path.join(root, 'app') });
        const record = store
          .getAll()
          .find((item) => item.options.sessionName === name);
        const reason = 'stopped by request (SIGKILL)';
        const footer = `Reason: exitCode=137 (${reason}) oomKilled=false`;
        const deadline = Date.now() + 10000;
        // Check the watcher before a status query can reconcile the same exit.
        while (
          Date.now() < deadline &&
          store.get(record.uuid)?.exitReason !== reason
        ) {
          spawnSync('sleep', ['0.1']);
        }
        expect(store.get(record.uuid)?.exitReason).toBe(reason);
        expect(fs.readFileSync(record.logPath, 'utf8')).toContain(footer);
        const status = cli(['--status', name, '--output-format', 'json'], root);
        expect(status.status).toBe(0);
        expect(JSON.parse(status.stdout).exitReason).toBe(reason);
      } finally {
        docker('rm', '-f', name);
        fs.rmSync(root, { recursive: true, force: true });
      }
    },
    120000
  );
});

describe('Docker hardening, environment and deadlines', () => {
  it.skipIf(!dockerReady)(
    'preserves hardening settings and re-reads variables and env files on resume',
    () => {
      const root = fs.mkdtempSync(path.join(os.tmpdir(), 'start-272-'));
      const name = `t272-harden-${process.pid}`;
      const resumed = `${name}-resume-1`;
      const envFile = path.join(root, 'worker.env');
      fs.writeFileSync(envFile, 'FROM_FILE=first-file\n');
      try {
        const launched = cli(
          [
            '--use-command-stream',
            '-i',
            'docker',
            '-d',
            '--keep-container',
            '--image',
            IMAGE,
            '--session',
            name,
            '--hardened',
            '--cap-add',
            'CHOWN',
            '--pids-limit',
            '32',
            '--docker-user',
            '12345:12345',
            '--env',
            'FROM_HOST',
            '--env',
            'INLINE=one=draft',
            '--env',
            'PATH=/usr/bin:/bin',
            '--env',
            'start.test-with-dash=docker-compatible',
            '--env-file',
            envFile,
            '--',
            'test "$(id -u)" = 12345 && touch /tmp/probe && ! touch /probe && printf "%s:%s:%s\\n" "$FROM_HOST" "$INLINE" "$FROM_FILE"',
          ],
          root,
          {
            FROM_HOST: 'first-host',
            START_DEBUG: '1',
            COMMAND_STREAM_TRACE: 'false',
          }
        );
        expect(launched.status).toBe(0);
        expect(launched.stderr).toContain('[command-stream] Launching docker');
        expect(docker('wait', name).out).toBe('0');
        expect(
          docker('inspect', '-f', '{{json .Config.Env}}', name).out
        ).toContain('start.test-with-dash=docker-compatible');
        expect(docker('logs', name).out).toContain(
          'first-host:one=draft:first-file'
        );
        const status = cli(['--status', name, '--output-format', 'json'], root);
        expect(status.status).toBe(0);
        expect(JSON.parse(status.stdout).options.env).toEqual([
          'FROM_HOST',
          'INLINE',
          'PATH',
          'start.test-with-dash',
        ]);
        expect(status.stdout).not.toContain('one=draft');
        expect(launched.stdout).not.toContain('one=draft');

        fs.writeFileSync(envFile, 'FROM_FILE=second-file\n');
        const restart = cli(['--resume', name, '--force-snapshot'], root, {
          FROM_HOST: 'second-host',
          INLINE: 'second-inline',
          PATH: process.env.PATH,
        });
        expect(restart.status).toBe(0);
        expect(docker('wait', resumed).out).toBe('0');
        expect(docker('logs', resumed).out).toContain(
          'second-host:second-inline:second-file'
        );
        const inspectFormat =
          '{{.HostConfig.CapDrop}} {{.HostConfig.CapAdd}} {{.HostConfig.SecurityOpt}} {{.HostConfig.ReadonlyRootfs}} {{.Config.User}} {{.HostConfig.PidsLimit}}';
        for (const container of [name, resumed]) {
          // Docker daemons differ in whether inspect echoes the CAP_ prefix a
          // capability was given with; both forms preserve the setting.
          expect(docker('inspect', '-f', inspectFormat, container).out).toMatch(
            /^\[ALL\] \[(CAP_)?CHOWN\] \[no-new-privileges\] true 12345:12345 32$/
          );
        }
      } finally {
        docker('rm', '-f', resumed, name);
        docker('image', 'rm', `start-command-resume/${name}:1`);
        fs.rmSync(root, { recursive: true, force: true });
      }
    },
    90000
  );

  it.skipIf(!dockerReady)(
    'resumes a writable container in place with its creation environment',
    () => {
      const root = fs.mkdtempSync(path.join(os.tmpdir(), 'start-277-'));
      const name = `t277-env-${process.pid}`;
      const envFile = path.join(root, 'worker.env');
      fs.writeFileSync(envFile, 'FROM_FILE=original\n');
      try {
        const launched = cli(
          [
            '-i',
            'docker',
            '-d',
            '--keep-container',
            '--image',
            IMAGE,
            '--session',
            name,
            '--env',
            'FROM_HOST',
            '--env-file',
            envFile,
            '--',
            'printf "saved" > /test-277',
          ],
          root,
          { FROM_HOST: 'original' }
        );
        expect(launched.status, launched.stderr).toBe(0);
        expect(docker('wait', name).out).toBe('0');
        const original = docker('inspect', '-f', '{{.Id}}', name).out;
        fs.writeFileSync(envFile, 'FROM_FILE=edited\n');
        const restart = cli(
          [
            '--resume',
            name,
            '--',
            'printf "%s:%s:%s:%s\\n" "$(cat /test-277)" "$FROM_HOST" "$FROM_FILE" "$START_ATTEMPT"',
          ],
          root,
          { FROM_HOST: 'edited' }
        );
        expect(restart.status, restart.stderr).toBe(0);
        expect(docker('wait', name).out).toBe('0');
        expect(docker('inspect', '-f', '{{.Id}}', name).out).toBe(original);
        expect(docker('logs', name).out).toContain('saved:original:original:2');
      } finally {
        docker('rm', '-f', name);
        fs.rmSync(root, { recursive: true, force: true });
      }
    },
    90000
  );

  for (const mode of ['attached', 'detached']) {
    it.skipIf(!dockerReady)(
      `records the ${mode} deadline and the real stop exit code`,
      () => {
        const root = fs.mkdtempSync(path.join(os.tmpdir(), 'start-274-'));
        const name = `t274-${mode}-${process.pid}`;
        try {
          const launch = cli(
            [
              '-i',
              'docker',
              `--${mode}`,
              '--keep-container',
              '--image',
              IMAGE,
              '--session',
              name,
              '--timeout',
              '2s',
              '--stop-timeout',
              '3',
              '--',
              'echo "deadline=$START_TIMEOUT_SECONDS"; trap "sleep 1; exit 17" TERM; for n in 1 2 3 4 5 6 7 8; do sleep 1; done',
            ],
            root
          );
          expect(launch.status).toBe(mode === 'detached' ? 0 : 17);
          expect(docker('wait', name).out).toBe('17');
          expect(docker('logs', name).out).toContain('deadline=2');
          const end = Date.now() + 12000;
          let record;
          do {
            const status = cli(
              ['--status', name, '--output-format', 'json'],
              root
            );
            record = JSON.parse(status.stdout);
            if (record.status === 'timed_out') {
              break;
            }
            spawnSync('sleep', ['0.2']);
          } while (Date.now() < end);
          expect(record.status).toBe('timed_out');
          expect(record.exitCode).toBe(17);
          expect(record.options.timeoutMs).toBe(2000);
        } finally {
          docker('rm', '-f', name);
          fs.rmSync(root, { recursive: true, force: true });
        }
      },
      45000
    );
  }
});

describe('terminal and SSH deadlines', () => {
  function terminalFixture(backend) {
    // macOS may put TMPDIR under a long private path. Screen's Unix socket
    // includes the session name and must fit in sockaddr_un.sun_path.
    const root = fs.mkdtempSync(
      path.join(backend === 'screen' ? '/tmp' : os.tmpdir(), 'start-274-')
    );
    const environment = { TERM: 'xterm' };
    if (backend === 'screen') {
      environment.SCREENDIR = path.join(root, 'screen');
    }
    return { root, environment };
  }

  for (const [backend, available] of [
    [
      'screen',
      process.platform !== 'win32' &&
        spawnSync('screen', ['--version']).status === 0,
    ],
    [
      'tmux',
      process.platform !== 'win32' && spawnSync('tmux', ['-V']).status === 0,
    ],
    [
      'ssh',
      process.platform !== 'win32' &&
        spawnSync('timeout', ['--preserve-status', '1', 'true']).status === 0,
    ],
  ]) {
    for (const mode of backend === 'tmux'
      ? ['detached']
      : ['attached', 'detached']) {
      it.skipIf(!available)(
        `records the ${mode} ${backend} deadline with the command's exit code`,
        () => {
          const { root, environment } = terminalFixture(backend);
          const name = `t274-${backend}-${mode}-${process.pid}`;
          const target = [];
          const signal = backend === 'ssh' ? 'TERM' : 'INT';
          if (backend === 'tmux') {
            environment.TMUX_TMPDIR = root;
            const sentinel = spawnSync(
              'tmux',
              ['new-session', '-d', '-s', 'existing', 'sleep 20'],
              {
                env: {
                  ...process.env,
                  ...environment,
                  START_APP_FOLDER: path.join(root, 'other'),
                },
              }
            );
            expect(sentinel.status).toBe(0);
          }
          if (backend === 'ssh') {
            const fixture = path.resolve(
              import.meta.dirname,
              '../../experiments/issue-275/local-ssh.sh'
            );
            fs.copyFileSync(fixture, path.join(root, 'ssh'));
            fs.chmodSync(path.join(root, 'ssh'), 0o700);
            environment.PATH = root + path.delimiter + process.env.PATH;
            target.push('--endpoint', 'local-shell');
          }
          const waitForTimeout = () => {
            let record;
            for (let attempt = 0; attempt < 30; attempt++) {
              const status = cli(
                ['--status', name, '--output-format', 'json'],
                root,
                environment
              );
              record = JSON.parse(status.stdout);
              if (
                !record.options.launchPending &&
                record.status === 'timed_out'
              ) {
                return record;
              }
              Bun.sleepSync(100);
            }
            return record;
          };
          try {
            const launched = cli(
              [
                '-i',
                backend,
                `--${mode}`,
                ...target,
                '--session',
                name,
                '--timeout',
                '1s',
                '--',
                `trap "exit 17" ${signal}; echo "limit=$START_TIMEOUT_SECONDS"; for i in 1 2 3 4 5; do sleep 1; done`,
              ],
              root,
              environment
            );
            expect(launched.status, launched.stdout + launched.stderr).toBe(
              mode === 'attached' ? 17 : 0
            );
            const record = waitForTimeout();
            expect(
              record.status,
              fs.existsSync(record.logPath)
                ? fs.readFileSync(record.logPath, 'utf8')
                : launched.stdout + launched.stderr
            ).toBe('timed_out');
            expect(record.exitCode).toBe(17);
            const output =
              backend === 'ssh' && mode === 'attached'
                ? launched.stdout
                : fs.readFileSync(record.logPath, 'utf8');
            expect(output).toContain('limit=1');
            if (backend === 'ssh' && mode === 'attached') {
              for (const [command, code, status] of [
                ['exit 124', 124, 'executed'],
                ['exec sleep 5', 143, 'timed_out'],
              ]) {
                const session = `${name}-${code}`;
                const result = cli(
                  [
                    '-i',
                    'ssh',
                    ...target,
                    '--session',
                    session,
                    '--timeout',
                    '1s',
                    '--',
                    command,
                  ],
                  root,
                  environment
                );
                expect(result.status, result.stdout + result.stderr).toBe(code);
                const stored = cli(
                  ['--status', session, '--output-format', 'json'],
                  root,
                  environment
                );
                expect(JSON.parse(stored.stdout)).toMatchObject({
                  status,
                  exitCode: code,
                });
              }
            }
            if (backend === 'screen' && mode === 'detached') {
              for (let attempt = 0; attempt < 30; attempt++) {
                if (
                  !spawnSync('screen', ['-ls', name], {
                    env: { ...process.env, ...environment },
                  })
                    .stdout.toString()
                    .includes(`.${name}`)
                ) {
                  break;
                }
                Bun.sleepSync(100);
              }
              const resumed = cli(
                ['--resume', name, '--', 'trap "exit 18" INT; sleep 5'],
                root,
                environment
              );
              expect(resumed.status).toBe(0);
              expect(waitForTimeout()).toMatchObject({
                status: 'timed_out',
                exitCode: 18,
                attempt: { number: 2 },
              });
            }
          } finally {
            if (backend === 'screen') {
              spawnSync('screen', ['-S', name, '-X', 'quit'], {
                env: { ...process.env, ...environment },
              });
            }
            if (backend === 'tmux') {
              spawnSync('tmux', ['kill-server'], {
                env: { ...process.env, ...environment },
              });
            }
            fs.rmSync(root, { recursive: true, force: true });
          }
        },
        30000
      );
    }
  }

  it.skipIf(spawnSync('screen', ['--version']).status !== 0)(
    'closes the Screen command when it ignores Ctrl+C',
    () => {
      const { root, environment } = terminalFixture('screen');
      const name = `t274-screen-grace-${process.pid}`;
      try {
        const result = cli(
          [
            '-i',
            'screen',
            '--attached',
            '--session',
            name,
            '--timeout',
            '1s',
            '--',
            "trap '' INT; sleep 20",
          ],
          root,
          environment
        );
        expect(result.status, result.stdout + result.stderr).toBe(137);
        const record = cli(['--status', name, '--output-format', 'json'], root);
        expect(JSON.parse(record.stdout)).toMatchObject({
          status: 'timed_out',
          exitCode: 137,
        });
      } finally {
        spawnSync('screen', ['-S', name, '-X', 'quit'], {
          env: { ...process.env, ...environment },
        });
        fs.rmSync(root, { recursive: true, force: true });
      }
    },
    30000
  );
});
