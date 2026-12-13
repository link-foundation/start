/**
 * Issue #253: command-stream 2.x returns completed `stdout` and `stderr` as
 * readable stream snapshots instead of strings. `--use-command-stream` must
 * still write the command's output to its log file.
 */
import { describe, it, expect } from 'bun:test';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

const CLI = path.join(import.meta.dirname, '../src/bin/cli.js');

describe('--use-command-stream log (#253)', () => {
  it('loads execution without compatibility and terminal modules', () => {
    const wrapper = pathToFileURL(
      path.join(import.meta.dirname, '../src/lib/command-stream.js')
    ).href;
    const result = spawnSync(
      process.execPath,
      [
        '-e',
        `import { plugin } from 'bun';
         import assert from 'node:assert/strict';
         const extras = [];
         const filter = /command-stream[/\\\\]src[/\\\\](shelljs|terminal|rust-repl)/;
         plugin({ name: 'observe execution imports', setup(builder) {
           builder.onLoad({ filter }, ({ path }) => { extras.push(path); });
         }});
         const wrapper = await import(${JSON.stringify(wrapper)});
         const core = await wrapper.getCommandStream();
         assert.equal(typeof core.$, 'function');
         assert.equal(typeof core.ProcessRunner, 'function');
         assert.deepEqual(extras, []);`,
      ],
      { encoding: 'utf8', timeout: 30000 }
    );
    expect(result.error).toBeUndefined();
    expect(result.stderr).toBe('');
    expect(result.status).toBe(0);
  });

  it.skipIf(process.platform === 'win32')(
    'streams piped input, retains both outputs, and reports a child failure',
    () => {
      for (const [options, enabled] of [
        [['--use-command-stream'], '0'],
        [[], '1'],
      ]) {
        const root = fs.mkdtempSync(path.join(os.tmpdir(), 'start-253-'));
        try {
          const result = spawnSync(
            process.execPath,
            [
              CLI,
              ...options,
              '--',
              'sh',
              '-c',
              'cat; echo err-253 >&2; exit 7',
            ],
            {
              env: {
                ...process.env,
                START_APP_FOLDER: path.join(root, 'app'),
                START_LOG_DIR: path.join(root, 'logs'),
                START_DISABLE_TRACKING: '1',
                START_DISABLE_AUTO_ISSUE: '1',
                START_DISABLE_LOG_UPLOAD: '1',
                START_SHADOW_MODE: '0',
                START_USE_COMMAND_STREAM: enabled,
              },
              input: 'input-253\n',
              encoding: 'utf8',
              timeout: 30000,
            }
          );
          expect(result.error).toBeUndefined();
          expect(result.status).toBe(7);
          expect(result.stdout).toContain('Using command-stream library');
          expect(result.stdout.split('\n')).toContain('input-253');
          expect(result.stderr).toBe('err-253\n');
          const logDir = path.join(root, 'logs', 'direct');
          const [logName] = fs.readdirSync(logDir);
          const log = fs.readFileSync(path.join(logDir, logName), 'utf8');
          expect(log).toContain('Execution Mode: command-stream\n');
          expect(log.split('\n')).toContain('input-253');
          expect(log.split('\n')).toContain('err-253');
          expect(log).toContain('Exit Code: 7\n');
        } finally {
          fs.rmSync(root, { recursive: true, force: true });
        }
      }
    },
    40000
  );
});
