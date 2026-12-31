import { expect, it } from 'bun:test';
import { spawnSync } from 'node:child_process';
import { resolve } from 'node:path';
import { probeDockerInfo } from '../src/lib/docker-utils.js';
import { runCommand } from '../src/lib/execution-control.js';

it('distinguishes a real process deadline from a signal or a command timeout', () => {
  const result = probeDockerInfo({
    timeout: 100,
    runner: (_, args, options) => {
      expect(args).toEqual(['info']);
      return runCommand(
        process.execPath,
        ['-e', 'setTimeout(() => {}, 2000)'],
        options
      );
    },
  });
  expect(result).toMatchObject({
    available: false,
    reason: 'timeout',
    attempts: 2,
    executionMayHaveStarted: false,
  });
});

it('stops on denial after a transient error and discards private diagnostics', () => {
  const errors = ['connection refused', 'permission denied'];
  const result = probeDockerInfo({
    runner: () => ({
      success: false,
      status: 1,
      stdout: 'private-probe',
      stderr: `Cannot connect to the Docker daemon at private-probe: ${errors.shift()}`,
    }),
  });
  expect(result.reason).toBe('access-denied');
  expect(result.attempts).toBe(2);
  expect(JSON.stringify(result)).not.toContain('private-probe');
});

it('discards private details even when the process adapter throws', () => {
  const result = probeDockerInfo({
    runner: () => {
      throw new Error('private-probe');
    },
  });
  expect(result.reason).toBe('unknown');
  expect(result.attempts).toBe(1);
  expect(JSON.stringify(result)).not.toContain('private-probe');
});

it('does not return unrelated fields or parser diagnostics from daemon capacity', () => {
  for (const stdout of [
    'private-probe',
    '{"Name":"private-probe","NCPU":4,"MemTotal":100}',
  ]) {
    const result = probeDockerInfo({
      capacity: true,
      runner: () => ({ success: true, stdout }),
    });
    expect(result.available).toBe(stdout.startsWith('{'));
    expect(JSON.stringify(result)).not.toContain('private-probe');
  }
});

it.skipIf(process.platform !== 'linux')(
  'classifies offline Docker failures and never replays a launch (#318)',
  () => {
    const result = spawnSync(
      'python3',
      [
        resolve(import.meta.dir, '../../experiments/issue-318/probe.py'),
        process.execPath,
        resolve(import.meta.dir, '../src/bin/cli.js'),
      ],
      { encoding: 'utf8' }
    );
    expect(result.status, result.stderr).toBe(0);
  },
  30000
);
