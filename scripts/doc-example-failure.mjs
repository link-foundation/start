import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import {
  existsSync,
  mkdirSync,
  readFileSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { delimiter, join } from 'node:path';

export function verifyAutomaticReport({ context, cli, sanitizer }) {
  const cwd = join(context.cwd, 'failure-example');
  const bin = join(cwd, 'bin');
  const packageDir = join(cwd, 'node_modules', '@doc-fixture', 'example-tool');
  const name = 'example-command';
  const repo = 'doc-fixture/example.tool';
  const issue = `https://github.com/${repo}/issues/1`;
  const argvFile = join(cwd, 'report-argv');
  const lookupFile = join(cwd, 'registry-lookup');
  const executable = (file, contents) =>
    writeFileSync(file, `#!/bin/sh\n${contents}\n`, { mode: 0o700 });
  mkdirSync(bin, { recursive: true });
  mkdirSync(packageDir, { recursive: true });
  writeFileSync(
    join(packageDir, 'package.json'),
    JSON.stringify({
      name: '@doc-fixture/example-tool',
      version: '1.0.0',
      bin: { [name]: name },
      repository: { type: 'git', url: `git+https://github.com/${repo}.git` },
    })
  );
  executable(join(packageDir, name), 'exit 17');
  symlinkSync(join(packageDir, name), join(bin, name));
  for (const manager of ['bun', 'npm']) {
    executable(
      join(bin, manager),
      'printf "%s\\n" "$*" >> "$START_DOC_REGISTRY_LOOKUP"\nexit 69'
    );
  }
  executable(
    join(bin, 'gh'),
    `case "$1/$2" in
  auth/status) [ "$#" = 2 ] ;;
  repo/view) [ "$3/$4/$5" = '${repo}/--json/name' ] ;;
  issue/create)
    printf '%s\\0' "$@" > "$START_DOC_REPORT_ARGV"
    printf '%s\\n' '${issue}' ;;
  *) exit 64 ;;
esac`
  );

  const run = (disableAutoIssue) =>
    spawnSync(cli.command, [...cli.prefix, '--', name], {
      cwd,
      encoding: 'utf8',
      env: {
        HOME: cwd,
        GH_CONFIG_DIR: cwd,
        PATH: [bin, context.env.PATH].join(delimiter),
        START_APP_FOLDER: join(cwd, 'store'),
        START_DISABLE_AUTO_ISSUE: disableAutoIssue,
        START_DISABLE_LOG_UPLOAD: '1',
        START_DISABLE_SUBSTITUTIONS: '1',
        START_DISABLE_TRACKING: '1',
        START_DOC_REGISTRY_LOOKUP: lookupFile,
        START_DOC_REPORT_ARGV: argvFile,
        START_LOG_DIR: join(cwd, 'logs'),
        START_SENSITIVE_DATA_SANITIZER: sanitizer,
        START_SHADOW_MODE: '0',
      },
    });
  const disabled = run('1');
  if (disabled.error) {
    throw disabled.error;
  }
  assert.equal(disabled.status, 17, disabled.stderr);
  assert.ok(!existsSync(argvFile), 'Automatic reporting is disabled');
  const result = run('0');
  if (result.error) {
    throw result.error;
  }
  assert.equal(result.status, 17, result.stderr);
  assert.ok(
    !existsSync(lookupFile),
    'Local metadata should avoid registry lookup'
  );
  assert.ok(
    result.stdout.includes(`Detected repository: https://github.com/${repo}`),
    result.stdout
  );
  assert.ok(result.stdout.includes(`Issue created: ${issue}`), result.stdout);
  const argv = readFileSync(argvFile, 'utf8').split('\0');
  assert.equal(argv.pop(), '');
  const body = argv.pop();
  assert.deepEqual(argv, [
    'issue',
    'create',
    '--repo',
    repo,
    '--title',
    `Command failed with exit code 17: ${name}`,
    '--body',
  ]);
  assert.ok(body, 'Expected a separate issue body argument');
  assert.ok(body.includes(`**Command:** \`${name}\``));
  assert.ok(body.includes('**Exit Code:** 17'));
}
