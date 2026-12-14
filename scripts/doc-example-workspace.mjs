import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { delimiter, join, relative, resolve } from 'node:path';

export async function verifyWorkspaceExamples({
  implementation,
  context,
  run,
  assertReference,
  verifyMultiplexers,
}) {
  const cwd = join(context.cwd, 'workspace');
  mkdirSync(cwd);
  const workspace = {
    ...context,
    cwd,
    env: {
      ...context.env,
      GIT_CONFIG_GLOBAL: '/dev/null',
      GIT_CONFIG_NOSYSTEM: '1',
      GIT_AUTHOR_NAME: 'Example Author',
      GIT_AUTHOR_EMAIL: 'author@example.invalid',
      GIT_COMMITTER_NAME: 'Example Author',
      GIT_COMMITTER_EMAIL: 'author@example.invalid',
    },
  };
  const git = spawnSync(
    'git',
    ['init', '-q', '--initial-branch=main'],
    workspace
  );
  assert.equal(git.status, 0, String(git.error ?? git.stderr));
  writeFileSync(join(cwd, 'file.txt'), 'documented file contents\n');
  writeFileSync(
    join(cwd, 'package.json'),
    JSON.stringify({ scripts: { start: 'bun start.js' } })
  );
  writeFileSync(join(cwd, 'start.js'), 'console.log("documented start");\n');
  writeFileSync(
    join(cwd, 'fixture.test.js'),
    'import { test, expect } from "bun:test";\n' +
      'test("documented Bun test", () => {\n' +
      '  expect(2 + 2).toBe(4);\n' +
      '  console.log("documented Bun test ran");\n' +
      '});\n'
  );
  const check = (args, pattern, references) => {
    for (const [file, command] of references) {
      assertReference({ file, text: `${command} ${args.join(' ')}\n` });
    }
    assert.match(run(args, workspace), pattern);
  };
  const everyReadme = [
    ['README.md', '$'],
    ['js/README.md', '$'],
    ['rust/README.md', 'start'],
  ];
  check(['ls', '-la'], /^.+ file\.txt\r?$/m, everyReadme);
  check(['cat', 'file.txt'], /^documented file contents\r?$/m, [
    everyReadme[0],
  ]);
  check(['git', 'status'], /^On branch main\r?$/m, everyReadme);
  check(
    ['bun', 'test'],
    /^documented Bun test ran\r?$/m,
    everyReadme.slice(0, 2)
  );
  const logical = 'bun test && echo "tests passed"';
  assertReference({ file: 'docs/USAGE.md', text: `$ '${logical}'` });
  const output = run([logical], workspace);
  assert.match(output, /^documented Bun test ran\r?$/m);
  assert.match(output, /^tests passed\r?$/m);

  const message = 'msg with spaces';
  for (const file of ['README.md', 'docs/USAGE.md']) {
    assertReference({ file, text: `$ git commit -m "${message}"` });
  }
  const staged = spawnSync('git', ['add', 'file.txt'], workspace);
  assert.equal(staged.status, 0, String(staged.error ?? staged.stderr));
  run(['git', 'commit', '-m', message], workspace);
  const revision = spawnSync('git', ['log', '-1', '--format=%s'], {
    ...workspace,
    encoding: 'utf8',
  });
  assert.equal(revision.status, 0, String(revision.error ?? revision.stderr));
  assert.equal(revision.stdout.trimEnd(), message);
  verifyWorkspaceConfiguration(workspace, run, assertReference);

  if (implementation === 'rust') {
    writeFileSync(
      join(cwd, 'Cargo.toml'),
      '[package]\nname = "start-doc-fixture"\nversion = "0.1.0"\nedition = "2021"\n'
    );
    mkdirSync(join(cwd, 'src'));
    writeFileSync(
      join(cwd, 'src/lib.rs'),
      '#[test]\nfn documented_cargo_test() {}\n'
    );
    assertReference({ file: 'rust/README.md', text: 'start cargo test\n' });
    assert.match(
      run(['cargo', 'test'], {
        ...workspace,
        env: {
          ...workspace.env,
          CARGO_TARGET_DIR: join(cwd, 'target'),
          CARGO_BUILD_JOBS: '1',
          CARGO_NET_OFFLINE: 'true',
        },
      }),
      /^test documented_cargo_test \.\.\. ok\r?$/m
    );
  }
  console.log(
    `${implementation}: verified documented workspace commands and test output`
  );

  if (verifyMultiplexers) {
    await verifyWorkspaceMultiplexers(workspace, run, assertReference);
    console.log(
      `${implementation}: verified documented Screen and tmux Bun launches`
    );
  }
  return cwd;
}

function verifyWorkspaceConfiguration(context, run, assertReference) {
  const { cwd, env } = context;
  const reference = (text) => assertReference({ file: 'README.md', text });

  reference('START_LOG_DIR=./logs $ bun test');
  const logged = run(['bun', 'test'], {
    ...context,
    env: { ...env, START_LOG_DIR: './logs' },
  });
  const path = logged.match(/^│ log +(.+)$/m)?.[1];
  assert.ok(path, logged);
  const log = resolve(cwd, path);
  assert.match(relative(cwd, log), /^logs[\\/]/);
  assert.match(readFileSync(log, 'utf8'), /^documented Bun test ran\r?$/m);

  const tools = join(cwd, 'example-tools');
  mkdirSync(tools);
  for (const command of ['install', 'npm']) {
    writeFileSync(
      join(tools, command),
      '#!/bin/sh\nprintf "%s: %s\\n" "${0##*/}" "$*"\n',
      { mode: 0o700 }
    );
  }
  const toolEnv = { ...env, PATH: [tools, env.PATH].join(delimiter) };
  reference('START_DISABLE_SUBSTITUTIONS=1 $ install lodash npm package');
  assert.match(
    run(['install', 'lodash', 'npm', 'package'], {
      ...context,
      env: { ...toolEnv, START_DISABLE_SUBSTITUTIONS: '1' },
    }),
    /^install: lodash npm package\r?$/m
  );

  const rule =
    'rule:\n  "install $packageName npm package"\n  "npm install $packageName"';
  reference(rule);
  reference(
    'START_SUBSTITUTIONS_PATH=/path/to/my-rules.lino $ install mypackage npm package'
  );
  const rules = join(cwd, 'my-rules.lino');
  writeFileSync(
    rules,
    `${rule.replace('"npm install $packageName"', '"npm install user-rule-$packageName"')}\n`
  );
  assert.match(
    run(['install', 'mypackage', 'npm', 'package'], {
      ...context,
      env: {
        ...toolEnv,
        START_DISABLE_SUBSTITUTIONS: '0',
        START_SUBSTITUTIONS_PATH: rules,
      },
    }),
    /^npm: install user-rule-mypackage\r?$/m
  );
}

async function verifyWorkspaceMultiplexers(context, run, assertReference) {
  const sockets = mkdtempSync('/tmp/start-doc-workspace-');
  const screenSockets = join(sockets, 'screen');
  mkdirSync(screenSockets, { mode: 0o700 });
  const env = {
    ...context.env,
    SCREENDIR: screenSockets,
    TMUX_TMPDIR: sockets,
  };
  delete env.STY;
  delete env.TMUX;
  const scoped = { ...context, env };
  const commands = [
    ['--isolated', 'tmux', '--', 'bun', 'start'],
    ['--isolated', 'screen', '--detached', '--', 'bun', 'start'],
    ['-i', 'tmux', '-s', 'my-session', '-d', 'bun', 'start'],
  ];
  try {
    for (const args of commands) {
      assertReference({ file: 'README.md', text: `$ ${args.join(' ')}\n` });
      const output = run(args, scoped);
      const id = output.match(/^│ session +([0-9a-f-]{36})\r*$/m)?.[1];
      assert.ok(id, output);
      const status = () =>
        JSON.parse(run(['--status', id, '--output-format', 'json'], scoped));
      let record = status();
      for (
        let attempt = 0;
        attempt < 50 && record.status === 'executing';
        attempt++
      ) {
        await Bun.sleep(200);
        record = status();
      }
      assert.equal(record.status, 'executed');
      assert.equal(record.exitCode, 0);
      if (args.includes('my-session')) {
        assert.equal(record.options.sessionName, 'my-session');
      }
      assert.match(
        await Bun.file(record.logPath).text(),
        /^documented start\r*$/m
      );
    }
  } finally {
    const sessions = spawnSync('screen', ['-ls'], {
      ...scoped,
      encoding: 'utf8',
    });
    for (const [, session] of (sessions.stdout ?? '').matchAll(
      /^\s+(\d+\.\S+)\s/gm
    )) {
      spawnSync('screen', ['-S', session, '-X', 'quit'], scoped);
    }
    spawnSync('tmux', ['kill-server'], scoped);
    rmSync(sockets, { recursive: true, force: true });
  }
}
