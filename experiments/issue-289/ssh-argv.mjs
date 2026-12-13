#!/usr/bin/env bun
// Reproduce OpenSSH's local argument concatenation without a remote server.
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

const root = await mkdtemp(join(tmpdir(), 'start-ssh-argv-'));
const remote = join(root, 'remote');
const binary = process.argv[2];
const command = binary
  ? [resolve(binary)]
  : [process.execPath, resolve(import.meta.dirname, '../../js/src/bin/cli.js')];

try {
  await writeFile(
    join(root, 'ssh'),
    `#!/usr/bin/env bun
const argv = process.argv.slice(2);
const target = argv.indexOf('fixture@127.0.0.1');
if (target === -1) process.exit(255);
const remote = argv.slice(target + 1).join(' ').replaceAll(
  '/tmp/start-command/logs/isolation/ssh', './remote'
);
const result = Bun.spawnSync(['/bin/sh', '-c', remote], {
  stdin: 'inherit', stdout: 'inherit', stderr: 'inherit',
});
process.exit(result.exitCode);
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
    START_SSH_LITERAL: 'shell expanded the variable',
  };
  delete env.START_EXECUTION_ID;
  delete env.START_ATTEMPT;
  const run = (mode, session) =>
    Bun.spawnSync({
      cmd: [
        ...command,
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
        'printf',
        '[%s]\\n',
        '$START_SSH_LITERAL',
        'a b',
        '',
      ],
      cwd: root,
      env,
      stdin: 'ignore',
    });
  const attached = run('--attached', 'argv-attached');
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
  // Make opening the remote log fail without changing system permissions.
  await mkdir(join(remote, 'argv-denied.log'));
  const denied = run('--detached', 'argv-denied');
  const expected = '[$START_SSH_LITERAL]\n[a b]\n[]\n';
  console.log(
    JSON.stringify({
      attached: attached.exitCode,
      attachedOutput: attached.stdout.toString().includes(expected),
      detached: detached.exitCode,
      detachedOutput: output,
      denied: denied.exitCode,
    })
  );
  assert.equal(attached.exitCode, 0, attached.stderr.toString());
  assert.ok(attached.stdout.toString().includes(expected));
  assert.equal(detached.exitCode, 0, detached.stderr.toString());
  assert.equal(output, expected);
  assert.ok(denied.exitCode > 0);
} finally {
  await rm(root, { force: true, recursive: true });
}
