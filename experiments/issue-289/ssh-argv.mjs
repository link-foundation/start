#!/usr/bin/env bun
// Reproduce OpenSSH's local argument concatenation without a remote server.
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

const root = await mkdtemp(join(tmpdir(), 'start-ssh-argv-'));
const remote = join(root, 'remote');
const binary = process.argv
  .slice(2)
  .find((arg) => arg !== '--use-command-stream');
const streaming = process.argv.includes('--use-command-stream');
const command = binary
  ? [resolve(binary)]
  : [process.execPath, resolve(import.meta.dirname, '../../js/src/bin/cli.js')];
const contract = (
  await Bun.file(
    new URL('../../parity/fixtures/contracts.json', import.meta.url)
  ).json()
)['command-stream'].ssh;

try {
  await writeFile(
    join(root, 'ssh'),
    `#!/usr/bin/env bun
const argv = process.argv.slice(2);
const target = argv.indexOf('fixture@127.0.0.1');
if (target === -1) process.exit(255);
if (process.env.START_TEST_SSH_FAILURE === '1') process.exit(255);
const checkInput = process.env.START_TEST_SSH_STDIN === '1';
if (checkInput) {
  process.stdout.write(await Bun.stdin.text());
  process.stderr.write(${JSON.stringify(contract.attachedStderr)});
}
const remote = argv.slice(target + 1).join(' ').replaceAll(
  '/tmp/start-command/logs/isolation/ssh', './remote'
);
const result = Bun.spawnSync(['/bin/sh', '-c', remote], {
  stdin: 'inherit', stdout: 'inherit', stderr: 'inherit',
});
process.exit(result.exitCode === 0 && checkInput ? 7 : result.exitCode);
`,
    { mode: 0o700 }
  );
  const env = {
    ...process.env,
    PATH: `${root}:${process.env.PATH}`,
    START_APP_FOLDER: join(root, 'app'),
    START_LOG_DIR: join(root, 'logs'),
    START_DISABLE_SUBSTITUTIONS: '1',
    START_DISABLE_AUTO_ISSUE: '1',
    START_DISABLE_LOG_UPLOAD: '1',
    START_SHADOW_MODE: '0',
    START_DEBUG: streaming ? '1' : '0',
    START_SSH_LITERAL: 'shell expanded the variable',
  };
  delete env.START_EXECUTION_ID;
  delete env.START_ATTEMPT;
  const run = (mode, session, environment = {}, stdin = 'ignore') =>
    Bun.spawnSync({
      cmd: [
        ...command,
        ...(streaming ? ['--use-command-stream'] : []),
        '--isolated',
        'ssh',
        mode,
        '--endpoint',
        'fixture@127.0.0.1',
        '--session',
        session,
        '--shell',
        'sh',
        '--',
        ...contract.command,
      ],
      cwd: root,
      env: { ...env, ...environment },
      stdin,
    });
  const selected = process.env.START_SSH_FIXTURE_CASE;
  const report = {};
  const checkLauncher = (result) => {
    report.usedCommandStream = result.stderr.toString().includes(contract.diagnostic);
    assert.equal(report.usedCommandStream, streaming);
  };
  if (!selected || selected === 'attached') {
  const attached = run(
    '--attached',
    'argv-attached',
    { START_TEST_SSH_STDIN: '1' },
    Buffer.from(contract.attachedInput)
  );
    const stdout = attached.stdout.toString();
    const stderr = attached.stderr.toString();
    report.attached = attached.exitCode;
    report.attachedOutput = stdout.includes(contract.output);
    report.forwardedInput = stdout.includes(contract.attachedInput);
    report.forwardedStderr = stderr.includes(contract.attachedStderr);
    assert.equal(report.attached, contract.attachedExitCode, stderr);
    assert.ok(report.attachedOutput);
    assert.ok(report.forwardedInput);
    assert.ok(report.forwardedStderr);
    checkLauncher(attached);
  }
  if (!selected || selected === 'detached') {
  const detached = run('--detached', 'argv-detached');
  let output;
  for (let poll = 0; poll < 40 && !output; poll++) {
    output = await readFile(join(remote, 'argv-detached.log'), 'utf8').catch(
      (error) => {
        if (error.code !== 'ENOENT') {
          throw error;
        }
      }
    );
    if (!output) {
      await Bun.sleep(50);
    }
  }
    report.detached = detached.exitCode;
    report.detachedOutput = output;
    assert.equal(report.detached, contract.detachedExitCode, detached.stderr.toString());
    assert.equal(output, contract.output);
    checkLauncher(detached);
  }
  if (!selected || selected === 'denied') {
    // Make opening the remote log fail without changing system permissions.
    await mkdir(join(remote, 'argv-denied.log'), { recursive: true });
    report.denied = run('--detached', 'argv-denied').exitCode;
    assert.ok(report.denied > 0);
  }
  if (!selected || selected === 'failed') {
    const failed = run('--detached', 'argv-failed', {
      START_TEST_SSH_FAILURE: '1',
    });
    report.failed = failed.exitCode;
    assert.equal(report.failed, contract.connectionFailureExitCode, failed.stderr.toString());
  }
  assert.ok(Object.keys(report).length, `Unknown SSH scenario: ${selected}`);
  console.log(JSON.stringify(report));
} finally {
  await rm(root, { force: true, recursive: true });
}
