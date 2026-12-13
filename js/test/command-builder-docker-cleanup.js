#!/usr/bin/env bun

import { describe, it } from 'node:test';
import assert from 'node:assert';
import { buildNextLevelCommand } from '../src/lib/command-builder.js';
import { toShellWords } from '../src/lib/shell-utils.js';

describe('command-builder docker cleanup forwarding', () => {
  it('forwards cleanup policy flags when a remaining level uses docker', () => {
    const command = buildNextLevelCommand(
      {
        isolatedStack: ['tmux', 'docker'],
        imageStack: [null, 'alpine'],
        keepContainerOnFail: true,
      },
      'npm test'
    );

    assert.deepEqual(toShellWords(command), [
      '$',
      '--isolated',
      'docker',
      '--image',
      'alpine',
      '--keep-container-on-fail',
      '--',
      'npm',
      'test',
    ]);
  });

  it('does not forward docker cleanup flags after the docker level is consumed', () => {
    const command = buildNextLevelCommand(
      {
        isolatedStack: ['docker', 'tmux'],
        imageStack: ['alpine', null],
        keepContainer: true,
      },
      'npm test'
    );

    assert.deepEqual(toShellWords(command), [
      '$',
      '--isolated',
      'tmux',
      '--',
      'npm',
      'test',
    ]);
  });

  it('forwards --init only to a remaining docker level (issue #244)', () => {
    const nested = buildNextLevelCommand(
      {
        isolatedStack: ['screen', 'docker'],
        imageStack: [null, 'alpine'],
        init: true,
      },
      'npm test'
    );
    assert.deepEqual(toShellWords(nested), [
      '$',
      '--isolated',
      'docker',
      '--image',
      'alpine',
      '--init',
      '--',
      'npm',
      'test',
    ]);

    const consumed = buildNextLevelCommand(
      {
        isolatedStack: ['docker', 'tmux'],
        imageStack: ['alpine', null],
        init: true,
      },
      'npm test'
    );
    assert.deepEqual(toShellWords(consumed), [
      '$',
      '--isolated',
      'tmux',
      '--',
      'npm',
      'test',
    ]);
  });
});
