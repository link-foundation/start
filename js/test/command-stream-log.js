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
const contract = JSON.parse(
  fs.readFileSync(
    new URL('../../parity/fixtures/contracts.json', import.meta.url),
    'utf8'
  )
)['command-stream'];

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
      for (const { options, environment } of contract.cases) {
        const root = fs.mkdtempSync(path.join(os.tmpdir(), 'start-253-'));
        try {
          const env = {
            ...process.env,
            START_APP_FOLDER: path.join(root, 'app'),
            START_LOG_DIR: path.join(root, 'logs'),
            START_DISABLE_TRACKING: '0',
            START_DISABLE_AUTO_ISSUE: '1',
            START_DISABLE_LOG_UPLOAD: '1',
            START_SHADOW_MODE: '0',
            START_USE_COMMAND_STREAM: environment,
          };
          delete env.START_EXECUTION_ID;
          delete env.START_ATTEMPT;
          const result = spawnSync(
            process.execPath,
            [CLI, ...options, ...contract.command],
            {
              env,
              input: contract.stdin,
              encoding: 'utf8',
              timeout: 30000,
            }
          );
          expect(result.error).toBeUndefined();
          expect(result.status).toBe(contract.exitCode);
          expect(result.stdout).toContain('Using command-stream library');
          expect(result.stdout.split('\n')).toContain(contract.stdin.trimEnd());
          expect(result.stderr).toBe(contract.stderr);
          const logDir = path.join(root, 'logs', 'direct');
          const [logName] = fs.readdirSync(logDir);
          const log = fs.readFileSync(path.join(logDir, logName), 'utf8');
          expect(log).toContain(`Execution Mode: ${contract.executionMode}\n`);
          expect(log.split('\n')).toContain(contract.stdin.trimEnd());
          expect(log.split('\n')).toContain(contract.stderr.trimEnd());
          expect(log).toContain(`Exit Code: ${contract.exitCode}\n`);
          const list = spawnSync(
            process.execPath,
            [CLI, '--list', '--output-format', 'json'],
            { env, encoding: 'utf8', timeout: 30000 }
          );
          expect(list.status).toBe(0);
          const { executions } = JSON.parse(list.stdout);
          expect(executions).toHaveLength(1);
          expect(executions[0].options.executionMode).toBe(
            contract.executionMode
          );
          expect(executions[0].exitCode).toBe(contract.exitCode);
        } finally {
          fs.rmSync(root, { recursive: true, force: true });
        }
      }
    },
    40000
  );
});
