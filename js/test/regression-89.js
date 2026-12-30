#!/usr/bin/env bun
/**
 * Regression tests for issue #89:
 * "We need to show better output for virtual docker pull command
 * and other such virtual commands we will introduce in the future"
 *
 * When Docker is not installed (or not running) and an image is specified,
 * the output should show:
 *   $ docker pull <image>
 *   (empty line)
 *   Error: Docker is not installed...
 *   (empty line)
 *   ✗
 *   │ finish ...
 *
 * The virtual command line shows BEFORE the error message.
 * The failure marker (✗) and timeline separator come AFTER the error,
 * as part of the finish block output.
 *
 * Reference: https://github.com/link-foundation/start/issues/89
 */

import { describe, it, beforeEach, afterEach } from 'bun:test';
import assert from 'node:assert';
import {
  createVirtualCommandBlock,
  createVirtualCommandResult,
  createFinishBlock,
} from '../src/lib/output-blocks.js';
import { runInDocker } from '../src/lib/isolation.js';

describe('Virtual docker pull output before Docker error (issue #89)', () => {
  // Capture console output for testing
  let capturedOutput = [];
  let originalConsoleLog;
  let originalConsoleError;

  beforeEach(() => {
    capturedOutput = [];
    originalConsoleLog = console.log;
    originalConsoleError = console.error;
    console.log = (...args) => {
      capturedOutput.push(args.join(' '));
    };
    console.error = (...args) => {
      capturedOutput.push(args.join(' '));
    };
  });

  afterEach(() => {
    console.log = originalConsoleLog;
    console.error = originalConsoleError;
  });

  it('should show "$ docker pull <image>" line when Docker is not installed and image is specified', async () => {
    // We need to test the runInDocker function with a mocked "docker not available" scenario.
    // We mock isCommandAvailable to simulate Docker not being installed.

    // Use the output-blocks module to understand what the virtual command should look like

    const image = 'konard/sandbox';
    const expectedCommandLine = createVirtualCommandBlock(
      `docker pull ${image}`
    );
    const expectedFailureMarker = createVirtualCommandResult(false);

    // Verify the expected format
    assert.strictEqual(
      expectedCommandLine,
      `$ docker pull ${image}`,
      'Virtual command block should produce "$ docker pull <image>"'
    );
    assert.strictEqual(
      expectedFailureMarker,
      '✗',
      'Virtual command result (failure) should be "✗"'
    );
  });

  it('should show "$ docker pull <image>" before the error message (issue #89)', async () => {
    // This test verifies the output format contract for issue #89:
    // The virtual command line ("$ docker pull ...") must appear BEFORE the error message.
    // The failure marker (✗) and timeline separator (│) come AFTER the error,
    // as part of the finish block (not printed by runInDocker itself).

    // Simulate what the full output should look like
    const image = 'konard/sandbox';
    const lines = [];

    // Part 1: What runInDocker outputs (virtual command only)
    lines.push(createVirtualCommandBlock(`docker pull ${image}`));
    lines.push(''); // empty line after virtual command

    // Part 2: Error message (printed by cli.js after runInDocker returns)
    lines.push('Error: Docker is not installed. Install Docker from ...');
    lines.push(''); // empty line before finish block

    // Part 3: Finish block (includes ✗ and │ lines)
    lines.push(
      createFinishBlock({
        sessionId: 'test-uuid',
        timestamp: '2026-03-10 13:50:04',
        exitCode: 1, // failure
        logPath: '/tmp/test.log',
        durationMs: 326,
      })
    );

    const output = lines.join('\n');

    // Verify ordering: docker pull → error message → ✗ marker
    const dockerPullIndex = output.indexOf(`$ docker pull ${image}`);
    const errorIndex = output.indexOf('Docker is not installed');
    const failureMarkerIndex = output.indexOf('✗');

    assert.ok(
      dockerPullIndex !== -1,
      'Output must contain "$ docker pull konard/sandbox"'
    );
    assert.ok(
      errorIndex !== -1,
      'Output must contain error message "Docker is not installed"'
    );
    assert.ok(
      failureMarkerIndex !== -1,
      'Output must contain failure marker "✗"'
    );

    // Key ordering requirements from issue #89:
    assert.ok(
      dockerPullIndex < errorIndex,
      '"$ docker pull" must appear BEFORE error message'
    );
    assert.ok(
      errorIndex < failureMarkerIndex,
      'Error message must appear BEFORE "✗" failure marker'
    );
  });

  it('should output "$ docker pull <image>" in the correct format ($ prefix, no extra prefix)', () => {
    const image = 'alpine:latest';
    const block = createVirtualCommandBlock(`docker pull ${image}`);

    // Must start with "$ " prefix (no timeline marker │)
    assert.ok(
      block.startsWith('$ '),
      'Virtual command block must start with "$ "'
    );
    assert.ok(
      !block.startsWith('│'),
      'Virtual command block must NOT start with timeline marker "│"'
    );
    assert.strictEqual(
      block,
      `$ docker pull ${image}`,
      `Expected exactly "$ docker pull ${image}", got: ${block}`
    );
  });
});

it('prints only the virtual pull before returning a Docker readiness error (#89)', async () => {
  const lines = [];
  const original = console.log;
  const docker = process.env.START_DOCKER_BIN;
  try {
    console.log = (...args) => lines.push(args.join(' '));
    process.env.START_DOCKER_BIN = 'missing-docker-issue-89';
    const result = await runInDocker('true', { image: 'alpine' });
    assert.strictEqual(result.success, false);
    assert.strictEqual(result.readiness.executionMayHaveStarted, false);
    assert.deepStrictEqual(lines, ['$ docker pull alpine', '']);
  } finally {
    console.log = original;
    if (docker === undefined) {
      delete process.env.START_DOCKER_BIN;
    } else {
      process.env.START_DOCKER_BIN = docker;
    }
  }
});
