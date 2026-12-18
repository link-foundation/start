#!/usr/bin/env bun
/**
 * Unit tests for the isolation module
 * Tests command availability checking and session name generation
 * Note: Actual isolation execution tests are integration tests that require the tools to be installed
 */

import { describe, it } from 'bun:test';
import assert from 'node:assert';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  isCommandAvailable,
  hasTTY,
  detectShellInEnvironment,
  getScreenVersion,
  supportsLogfileOption,
  resetScreenVersionCache,
  getDefaultDockerImage,
  canRunLinuxDockerImages,
  wrapCommandWithUser,
  runInScreen,
  runInTmux,
  runInDocker,
  runInSsh,
  runIsolated,
  isInteractiveShellCommand,
} from '../src/lib/isolation.js';
import { isDockerAvailable } from '../src/lib/docker-utils.js';
import { execSync, spawnSync } from 'node:child_process';
import {
  SCREEN_UNLISTED_GRACE_POLLS,
  isScreenRunFinished,
} from '../src/lib/screen-isolation.js';

it.skipIf(
  process.platform === 'win32' || !Bun.which('tmux') || !Bun.which('python3')
)(
  'keeps interactive tmux launcher diagnostics on caller stderr',
  () => {
    const fixture = fileURLToPath(
      new URL('../../experiments/issue-280/tmux-stderr.py', import.meta.url)
    );
    const cli = path.resolve(import.meta.dirname, '../src/bin/cli.js');
    const result = spawnSync(
      'python3',
      ['-B', fixture, process.execPath, cli],
      {
        encoding: 'utf8',
      }
    );
    assert.strictEqual(result.status, 0, result.stdout + result.stderr);
  },
  35_000
);

for (const [launcher, args] of [
  ['native', []],
  ['command-stream', ['--use-command-stream']],
]) {
  // Each scenario starts a real CLI and SSH client. Give each its own
  // assertion so a slow launcher cannot consume the next scenario's budget.
  for (const scenario of ['attached', 'detached', 'denied', 'failed']) {
    it.skipIf(process.platform === 'win32')(
      `checks SSH ${scenario} with the ${launcher} launcher`,
      () => {
        const fixture = fileURLToPath(
          new URL('../../experiments/issue-289/ssh-argv.mjs', import.meta.url)
        );
        const result = spawnSync(process.execPath, [fixture, ...args], {
          encoding: 'utf8',
          env: { ...process.env, START_SSH_FIXTURE_CASE: scenario },
        });
        if (result.error) {
          throw result.error;
        }
        assert.strictEqual(result.status, 0, result.stdout + result.stderr);
      },
      15_000
    );
  }
}

it.skipIf(process.platform === 'win32')(
  'records a failed detached SSH launch with the client exit status',
  () => {
    const cwd = mkdtempSync(path.join(tmpdir(), 'start-detached-ssh-'));
    try {
      writeFileSync(path.join(cwd, 'ssh'), '#!/bin/sh\nexit 255\n', {
        mode: 0o700,
      });
      const env = {
        ...process.env,
        PATH: `${cwd}${path.delimiter}${process.env.PATH}`,
        START_APP_FOLDER: path.join(cwd, 'app'),
        START_LOG_DIR: path.join(cwd, 'logs'),
        START_DISABLE_AUTO_ISSUE: '1',
        START_DISABLE_LOG_UPLOAD: '1',
        START_SHADOW_MODE: '0',
      };
      delete env.START_EXECUTION_ID;
      delete env.START_ATTEMPT;
      const cli = path.resolve(import.meta.dirname, '../src/bin/cli.js');
      const run = (args) =>
        spawnSync(process.execPath, [cli, ...args], {
          cwd,
          env,
          encoding: 'utf8',
        });
      const launch = run([
        '--isolated',
        'ssh',
        '--detached',
        '--endpoint',
        'user@127.0.0.1',
        '--session',
        'offline-ssh',
        '--shell',
        'sh',
        '--',
        'echo',
        'hello',
      ]);
      assert.strictEqual(launch.status, 255, launch.stdout + launch.stderr);
      assert.ok(
        !launch.stdout.includes('Command started in detached SSH session')
      );
      const query = run(['--list', '--running', '--output-format', 'json']);
      assert.strictEqual(query.status, 0, query.stderr);
      assert.deepStrictEqual(JSON.parse(query.stdout).executions, []);
      const result = run([
        '--status',
        'offline-ssh',
        '--output-format',
        'json',
      ]);
      assert.strictEqual(result.status, 0, result.stderr);
      const record = JSON.parse(result.stdout);
      assert.strictEqual(record.status, 'executed');
      assert.strictEqual(record.exitCode, 255);
    } finally {
      rmSync(cwd, { force: true, recursive: true });
    }
  }
);

describe('Isolation Module', () => {
  describe('wrapCommandWithUser', () => {
    it('should return command unchanged when user is null', () => {
      const command = 'echo hello';
      const result = wrapCommandWithUser(command, null);
      assert.strictEqual(result, command);
    });

    it('should wrap command with sudo when user is specified', () => {
      const command = 'echo hello';
      const result = wrapCommandWithUser(command, 'john');
      assert.ok(result.includes('sudo'));
      assert.ok(result.includes('-u john'));
      assert.ok(result.includes('echo hello'));
    });

    it('should escape single quotes in command', () => {
      const command = "echo 'hello'";
      const result = wrapCommandWithUser(command, 'www-data');
      // Should escape quotes properly for shell
      assert.ok(result.includes('sudo'));
      assert.ok(result.includes('-u www-data'));
    });

    it('should use non-interactive sudo', () => {
      const command = 'npm start';
      const result = wrapCommandWithUser(command, 'john');
      // Should include -n flag for non-interactive
      assert.ok(result.includes('sudo -n'));
    });
  });

  describe('isCommandAvailable', () => {
    it('should return true for common commands (echo)', () => {
      // echo is available on all platforms
      const result = isCommandAvailable('echo');
      assert.strictEqual(result, true);
    });

    it('should return true for node', () => {
      // node should be available since we are running tests with it
      const result = isCommandAvailable('node');
      assert.strictEqual(result, true);
    });

    it('should return false for non-existent command', () => {
      const result = isCommandAvailable('nonexistent-command-12345');
      assert.strictEqual(result, false);
    });

    it('should return false for empty command', () => {
      const result = isCommandAvailable('');
      assert.strictEqual(result, false);
    });
  });

  describe('hasTTY', () => {
    it('should return a boolean', () => {
      const result = hasTTY();
      assert.strictEqual(typeof result, 'boolean');
    });

    it('should return false when running in test environment (no TTY)', () => {
      // When running tests, we typically don't have a TTY
      const result = hasTTY();
      // This should be false in CI/test environments
      console.log(`  hasTTY: ${result}`);
      assert.ok(typeof result === 'boolean');
    });
  });

  describe('isolation environment checks', () => {
    // These tests check if specific isolation environments are available
    // They don't fail if not installed, just report status

    it('should check if screen is available', () => {
      const result = isCommandAvailable('screen');
      console.log(`  screen available: ${result}`);
      assert.ok(typeof result === 'boolean');
    });

    it('should check if tmux is available', () => {
      const result = isCommandAvailable('tmux');
      console.log(`  tmux available: ${result}`);
      assert.ok(typeof result === 'boolean');
    });

    it('should check if docker is available', () => {
      const result = isCommandAvailable('docker');
      console.log(`  docker available: ${result}`);
      assert.ok(typeof result === 'boolean');
    });

    it('should check if ssh is available', () => {
      const result = isCommandAvailable('ssh');
      console.log(`  ssh available: ${result}`);
      assert.ok(typeof result === 'boolean');
    });
  });

  describe('getScreenVersion', () => {
    it('should return version object or null', () => {
      // Reset cache before testing
      resetScreenVersionCache();
      const version = getScreenVersion();

      if (isCommandAvailable('screen')) {
        // If screen is installed, we should get a version object
        assert.ok(
          version !== null,
          'Should return version object when screen is installed'
        );
        assert.ok(typeof version.major === 'number', 'major should be number');
        assert.ok(typeof version.minor === 'number', 'minor should be number');
        assert.ok(typeof version.patch === 'number', 'patch should be number');
        console.log(
          `  Detected screen version: ${version.major}.${version.minor}.${version.patch}`
        );
      } else {
        // If screen is not installed, we should get null
        assert.strictEqual(
          version,
          null,
          'Should return null when screen is not installed'
        );
        console.log('  screen not installed, version is null');
      }
    });

    it('should cache the version result', () => {
      // Reset cache first
      resetScreenVersionCache();

      // Call twice
      const version1 = getScreenVersion();
      const version2 = getScreenVersion();

      // Results should be identical (same object reference if cached)
      assert.strictEqual(
        version1,
        version2,
        'Cached version should return same object'
      );
    });
  });

  describe('supportsLogfileOption', () => {
    it('should return boolean', () => {
      // Reset cache before testing
      resetScreenVersionCache();
      const result = supportsLogfileOption();
      assert.ok(typeof result === 'boolean', 'Should return a boolean');
      console.log(`  supportsLogfileOption: ${result}`);
    });

    it('should return true for screen >= 4.5.1', () => {
      // This tests the logic by checking the current system
      resetScreenVersionCache();
      const version = getScreenVersion();

      if (version) {
        const expected =
          version.major > 4 ||
          (version.major === 4 && version.minor > 5) ||
          (version.major === 4 && version.minor === 5 && version.patch >= 1);
        const result = supportsLogfileOption();
        assert.strictEqual(
          result,
          expected,
          `Version ${version.major}.${version.minor}.${version.patch} should ${expected ? 'support' : 'not support'} -Logfile`
        );
        console.log(
          `  Version ${version.major}.${version.minor}.${version.patch}: -Logfile supported = ${result}`
        );
      } else {
        // If no version detected, should return false (fallback to safe method)
        const result = supportsLogfileOption();
        assert.strictEqual(
          result,
          false,
          'Should return false when version cannot be detected'
        );
      }
    });
  });
});

describe('Isolation Runner Error Handling', () => {
  // These tests verify error messages when backends are not available

  describe('runInScreen', () => {
    it('should return informative error if screen is not installed', async () => {
      // Skip if screen is installed
      if (isCommandAvailable('screen')) {
        console.log('  Skipping: screen is installed');
        return;
      }

      const result = await runInScreen('echo test', { detached: true });
      assert.strictEqual(result.success, false);
      assert.ok(result.message.includes('screen is not installed'));
      assert.ok(
        result.message.includes('apt-get') || result.message.includes('brew')
      );
    });
  });

  describe('runInTmux', () => {
    it('should return informative error if tmux is not installed', async () => {
      // Skip if tmux is installed
      if (isCommandAvailable('tmux')) {
        console.log('  Skipping: tmux is installed');
        return;
      }

      const result = await runInTmux('echo test', { detached: true });
      assert.strictEqual(result.success, false);
      assert.ok(result.message.includes('tmux is not installed'));
      assert.ok(
        result.message.includes('apt-get') || result.message.includes('brew')
      );
    });
  });

  describe('runInDocker', () => {
    it('should return informative error if docker is not installed', async () => {
      // Skip if docker is installed
      if (isCommandAvailable('docker')) {
        console.log('  Skipping: docker is installed');
        return;
      }

      const result = await runInDocker('echo test', {
        image: 'alpine',
        detached: true,
      });
      assert.strictEqual(result.success, false);
      assert.ok(
        result.message.toLowerCase().includes('docker is not installed')
      );
    });

    it('should require image option', async () => {
      // Skip if docker is not installed - the error will be about docker not being installed
      if (!isCommandAvailable('docker')) {
        console.log('  Skipping: docker not installed');
        return;
      }
      // Skip if the daemon is not running - the error will be about the daemon
      // instead of the missing image (Windows CI runners ship the docker CLI
      // without a running daemon).
      if (!isDockerAvailable()) {
        console.log('  Skipping: docker daemon not running');
        return;
      }

      const result = await runInDocker('echo test', { detached: true });
      assert.strictEqual(result.success, false);
      // Message should mention image requirement
      assert.ok(
        result.message.includes('image') ||
          result.message.includes('--image') ||
          result.message.includes('Docker isolation requires')
      );
    });
  });

  describe('runInSsh', () => {
    it('should return informative error if ssh is not installed', async () => {
      // Skip if ssh is installed
      if (isCommandAvailable('ssh')) {
        console.log('  Skipping: ssh is installed');
        return;
      }

      const result = await runInSsh('echo test', {
        endpoint: 'user@example.com',
        detached: true,
      });
      assert.strictEqual(result.success, false);
      assert.ok(result.message.includes('ssh is not installed'));
      assert.ok(
        result.message.includes('apt-get') || result.message.includes('brew')
      );
    });

    it('should require endpoint option', async () => {
      // This test works regardless of ssh installation
      const result = await runInSsh('echo test', { detached: true });
      assert.strictEqual(result.success, false);
      // Message should mention endpoint requirement
      assert.ok(
        result.message.includes('endpoint') ||
          result.message.includes('--endpoint') ||
          result.message.includes('SSH isolation requires')
      );
    });
  });
});

describe('Isolation Keep-Alive Behavior', () => {
  // Tests for the --keep-alive option behavior
  // These test the message output and options handling

  describe('runInScreen keep-alive messages', () => {
    it('should include auto-exit message by default in detached mode', async () => {
      if (!isCommandAvailable('screen')) {
        console.log('  Skipping: screen not installed');
        return;
      }

      const result = await runInScreen('echo test', {
        session: `test-autoexit-${Date.now()}`,
        detached: true,
        keepAlive: false,
      });

      assert.strictEqual(result.success, true);
      assert.ok(
        result.message.includes('exit automatically'),
        'Message should indicate auto-exit behavior'
      );

      // Clean up
      try {
        execSync(`screen -S ${result.sessionName} -X quit`, {
          stdio: 'ignore',
        });
      } catch {
        // Session may have already exited
      }
    });

    it('should include keep-alive message when keepAlive is true', async () => {
      if (!isCommandAvailable('screen')) {
        console.log('  Skipping: screen not installed');
        return;
      }

      const result = await runInScreen('echo test', {
        session: `test-keepalive-${Date.now()}`,
        detached: true,
        keepAlive: true,
      });

      assert.strictEqual(result.success, true);
      assert.ok(
        result.message.includes('stay alive'),
        'Message should indicate keep-alive behavior'
      );

      // Clean up
      try {
        execSync(`screen -S ${result.sessionName} -X quit`, {
          stdio: 'ignore',
        });
      } catch {
        // Ignore cleanup errors
      }
    });
  });

  describe('runInTmux keep-alive messages', () => {
    it('should include auto-exit message by default in detached mode', async () => {
      if (!isCommandAvailable('tmux')) {
        console.log('  Skipping: tmux not installed');
        return;
      }

      const result = await runInTmux('echo test', {
        session: `test-autoexit-${Date.now()}`,
        detached: true,
        keepAlive: false,
      });

      assert.strictEqual(result.success, true);
      assert.ok(
        result.message.includes('exit automatically'),
        'Message should indicate auto-exit behavior'
      );

      // Clean up
      try {
        execSync(`tmux kill-session -t ${result.sessionName}`, {
          stdio: 'ignore',
        });
      } catch {
        // Session may have already exited
      }
    });

    it('should include keep-alive message when keepAlive is true', async () => {
      if (!isCommandAvailable('tmux')) {
        console.log('  Skipping: tmux not installed');
        return;
      }

      const result = await runInTmux('echo test', {
        session: `test-keepalive-${Date.now()}`,
        detached: true,
        keepAlive: true,
      });

      assert.strictEqual(result.success, true);
      assert.ok(
        result.message.includes('stay alive'),
        'Message should indicate keep-alive behavior'
      );

      // Clean up
      try {
        execSync(`tmux kill-session -t ${result.sessionName}`, {
          stdio: 'ignore',
        });
      } catch {
        // Ignore cleanup errors
      }
    });
  });

  describe('runInDocker keep-alive messages', () => {
    // Use the canRunLinuxDockerImages function from isolation module
    // to properly detect if Linux containers can run (handles Windows containers mode)

    it('should include auto-exit message by default in detached mode', async () => {
      if (!canRunLinuxDockerImages()) {
        console.log(
          '  Skipping: docker not available, daemon not running, or Linux containers not supported'
        );
        return;
      }

      const containerName = `test-autoexit-${Date.now()}`;
      const result = await runInDocker('echo test', {
        image: 'alpine:latest',
        session: containerName,
        detached: true,
        keepAlive: false,
      });

      assert.strictEqual(result.success, true);
      assert.ok(
        result.message.includes('exit automatically'),
        'Message should indicate auto-exit behavior'
      );

      // Clean up
      try {
        execSync(`docker rm -f ${containerName}`, { stdio: 'ignore' });
      } catch {
        // Container may have already been removed
      }
    });

    it('should include keep-alive message when keepAlive is true', async () => {
      if (!canRunLinuxDockerImages()) {
        console.log(
          '  Skipping: docker not available, daemon not running, or Linux containers not supported'
        );
        return;
      }

      const containerName = `test-keepalive-${Date.now()}`;
      const result = await runInDocker('echo test', {
        image: 'alpine:latest',
        session: containerName,
        detached: true,
        keepAlive: true,
      });

      assert.strictEqual(result.success, true);
      assert.ok(
        result.message.includes('stay alive'),
        'Message should indicate keep-alive behavior'
      );

      // Clean up
      try {
        execSync(`docker rm -f ${containerName}`, { stdio: 'ignore' });
      } catch {
        // Ignore cleanup errors
      }
    });
  });
});

describe('Isolation Runner with Available Backends', () => {
  // Integration-style tests that run if backends are available
  // These test actual execution in detached mode (quick and non-blocking)

  // Screen integration tests moved to screen-integration.js
  // to keep file under the 1000-line limit.

  describe('runInTmux (if available)', () => {
    it('should run command in detached tmux session', async () => {
      if (!isCommandAvailable('tmux')) {
        console.log('  Skipping: tmux not installed');
        return;
      }

      const result = await runInTmux('echo "test from tmux"', {
        session: `test-session-${Date.now()}`,
        detached: true,
      });

      assert.strictEqual(result.success, true);
      assert.ok(result.sessionName);
      assert.ok(result.message.includes('tmux'));
      assert.ok(result.message.includes('Reattach with'));

      // Clean up the session
      try {
        execSync(`tmux kill-session -t ${result.sessionName}`, {
          stdio: 'ignore',
        });
      } catch {
        // Session may have already exited
      }
    });
  });

  describe('runIsolated dispatcher', () => {
    it('should dispatch to correct backend', async () => {
      // Test with a backend that returns predictable error for missing tools
      const result = await runIsolated('nonexistent-backend', 'echo test', {});
      assert.strictEqual(result.success, false);
      assert.ok(result.message.includes('Unknown isolation environment'));
    });

    it('should pass options to backend', async () => {
      // Test docker with explicit image - should work if docker is installed
      // or fail with docker-not-installed error (not image-required error)
      const result = await runIsolated('docker', 'echo test', {
        image: 'alpine:latest',
      });
      // If docker is not installed, we get a docker-related error
      // If docker is installed, it might succeed or fail for other reasons
      if (!result.success) {
        assert.ok(
          result.message.toLowerCase().includes('docker'),
          `Expected docker-related error, got: ${result.message}`
        );
      }
    });
  });
});

describe('Default Docker Image Detection', () => {
  describe('getDefaultDockerImage', () => {
    it('should return a valid Docker image string', () => {
      const image = getDefaultDockerImage();
      assert.ok(image, 'Should return a non-empty string');
      assert.ok(typeof image === 'string', 'Should return a string');
    });

    it('should return an image with a tag', () => {
      const image = getDefaultDockerImage();
      assert.ok(image.includes(':'), 'Image should have a tag (e.g., :latest)');
    });

    it('should return a known base image', () => {
      const image = getDefaultDockerImage();
      const knownImages = [
        'alpine:latest',
        'ubuntu:latest',
        'debian:latest',
        'archlinux:latest',
        'fedora:latest',
        'centos:latest',
      ];
      assert.ok(
        knownImages.includes(image),
        `Image '${image}' should be one of the known base images: ${knownImages.join(', ')}`
      );
    });
  });
});

describe('detectShellInEnvironment', () => {
  it('should return the forced shell when shellPreference is not auto', () => {
    const result = detectShellInEnvironment(
      'docker',
      { image: 'alpine:latest' },
      'bash'
    );
    assert.strictEqual(result, 'bash');
  });

  it('should return zsh when shellPreference is zsh', () => {
    const result = detectShellInEnvironment(
      'ssh',
      { endpoint: 'user@host' },
      'zsh'
    );
    assert.strictEqual(result, 'zsh');
  });

  it('should return sh when shellPreference is sh', () => {
    const result = detectShellInEnvironment(
      'docker',
      { image: 'alpine:latest' },
      'sh'
    );
    assert.strictEqual(result, 'sh');
  });

  it('should return sh fallback when docker image is not provided', () => {
    const result = detectShellInEnvironment('docker', {}, 'auto');
    assert.strictEqual(result, 'sh');
  });

  it('should return sh fallback when ssh endpoint is not provided', () => {
    const result = detectShellInEnvironment('ssh', {}, 'auto');
    assert.strictEqual(result, 'sh');
  });

  it('should return sh fallback for unknown environment', () => {
    const result = detectShellInEnvironment('screen', {}, 'auto');
    assert.strictEqual(result, 'sh');
  });

  it('should auto-detect shell in docker if docker is available', () => {
    if (!canRunLinuxDockerImages()) {
      console.log('  Skipping: Docker cannot run Linux container images');
      return;
    }
    // Use alpine:latest which is commonly available and has sh
    // This test just verifies we get a valid shell back
    const result = detectShellInEnvironment(
      'docker',
      { image: 'alpine:latest' },
      'auto'
    );
    const shellName = path.basename(result);
    assert.ok(
      ['bash', 'zsh', 'sh'].includes(shellName),
      `Expected a valid shell (bash/zsh/sh), got: ${result}`
    );
    console.log(`  Detected shell in alpine:latest: ${result}`);
  });

  it('should read shell preference from options.shell', () => {
    // Test that detectShellInEnvironment respects options.shell field
    const result = detectShellInEnvironment(
      'docker',
      { image: 'alpine:latest', shell: 'bash' },
      'bash'
    );
    assert.strictEqual(result, 'bash');
  });
});

describe('Shell option forwarding to isolation runners', () => {
  // These tests verify that the shell option is properly forwarded
  // through the call chain: cli.js -> runIsolated -> runInDocker/runInSsh

  describe('runInDocker shell option', () => {
    it('should accept shell option in options object', async () => {
      if (!canRunLinuxDockerImages()) {
        console.log('  Skipping: Docker cannot run Linux container images');
        return;
      }

      // Test with explicit shell option - just verify the option is accepted
      // and the function runs (it may fail if image is not available)
      const result = await runInDocker('echo test', {
        image: 'alpine:latest',
        detached: true,
        shell: 'sh',
      });
      // If docker is available, verify the result
      console.log(`  runInDocker with --shell sh result: ${result.success}`);
      // The result can be success or failure depending on docker availability
      // The important thing is no crash due to missing shell option
      assert.ok(typeof result.success === 'boolean');
    });
  });

  describe('runInSsh shell option', () => {
    it('should accept shell option in options object', async () => {
      // SSH requires endpoint, so without it we get expected error
      const result = await runInSsh('echo test', {
        detached: true,
        shell: 'bash',
      });
      assert.strictEqual(result.success, false);
      // Should fail with endpoint error, not shell option error
      assert.ok(
        result.message.includes('endpoint') ||
          result.message.includes('--endpoint') ||
          result.message.includes('SSH isolation requires')
      );
    });

    it('should use auto mode when shell option is auto', async () => {
      // Verify auto mode doesn't crash
      const result = await runInSsh('echo test', {
        detached: true,
        shell: 'auto',
      });
      assert.strictEqual(result.success, false);
      // Should fail with endpoint error in auto mode
      assert.ok(
        result.message.includes('endpoint') ||
          result.message.includes('--endpoint') ||
          result.message.includes('SSH isolation requires')
      );
    });
  });
});

describe('isInteractiveShellCommand (issue #84)', () => {
  it('should return true for "bash"', () => {
    assert.strictEqual(isInteractiveShellCommand('bash'), true);
  });

  it('should return true for "zsh"', () => {
    assert.strictEqual(isInteractiveShellCommand('zsh'), true);
  });

  it('should return true for "sh"', () => {
    assert.strictEqual(isInteractiveShellCommand('sh'), true);
  });

  it('should return true for "/bin/bash"', () => {
    assert.strictEqual(isInteractiveShellCommand('/bin/bash'), true);
  });

  it('should return true for "/usr/bin/zsh"', () => {
    assert.strictEqual(isInteractiveShellCommand('/usr/bin/zsh'), true);
  });

  it('should return true for "bash -l" (login flag, no -c)', () => {
    assert.strictEqual(isInteractiveShellCommand('bash -l'), true);
  });

  it('should return false for "bash -c echo"', () => {
    assert.strictEqual(isInteractiveShellCommand('bash -c echo'), false);
  });

  it('should return false for "bash -c \'echo hi\'"', () => {
    assert.strictEqual(isInteractiveShellCommand("bash -c 'echo hi'"), false);
  });

  it('should return false for "npm test"', () => {
    assert.strictEqual(isInteractiveShellCommand('npm test'), false);
  });

  it('should return false for "echo hello"', () => {
    assert.strictEqual(isInteractiveShellCommand('echo hello'), false);
  });

  it('should return false for "ls -la"', () => {
    assert.strictEqual(isInteractiveShellCommand('ls -la'), false);
  });

  it('should return false for empty string', () => {
    assert.strictEqual(isInteractiveShellCommand(''), false);
  });

  it('should return false for "  "', () => {
    assert.strictEqual(isInteractiveShellCommand('  '), false);
  });
});

describe('isScreenRunFinished', () => {
  // `screen -dmS` can return before `screen -ls` lists the session; a failed
  // command then read as exit 0 (Rust CI run 39873000384).

  it('waits while the session is listed', () => {
    assert.strictEqual(isScreenRunFinished(true, true, 0), false);
  });

  it('finishes once the session is gone and its exit code is written', () => {
    assert.strictEqual(isScreenRunFinished(false, true, 1), true);
  });

  it('keeps polling an unlisted session without an exit code', () => {
    assert.strictEqual(isScreenRunFinished(false, false, 1), false);
    assert.strictEqual(
      isScreenRunFinished(false, false, SCREEN_UNLISTED_GRACE_POLLS - 1),
      false
    );
  });

  it('gives up after the grace polls', () => {
    assert.strictEqual(
      isScreenRunFinished(false, false, SCREEN_UNLISTED_GRACE_POLLS),
      true
    );
  });
});
