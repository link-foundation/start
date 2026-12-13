#!/usr/bin/env bun

import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  verifyDockerCliArguments,
  verifyDockerPercentages,
  verifyDockerRecovery,
  verifyDockerRuntime,
  verifyHardenedDockerExample,
} from './doc-example-docker.mjs';
import {
  waitForOutput,
  withAttachedTerminal,
} from './doc-example-terminal.mjs';
import { verifyWorkspaceExamples } from './doc-example-workspace.mjs';

const root = dirname(dirname(fileURLToPath(import.meta.url)));
const manifestPath = join(root, 'docs/examples/tested-examples.json');
const manifest = JSON.parse(readFileSync(manifestPath, 'utf8'));

const args = process.argv.slice(2);
const implArg = readOption('--implementation') || 'js';
const implementations = implArg === 'all' ? ['js', 'rust'] : [implArg];
const rustBinary = readOption('--rust-binary');

function readOption(name) {
  const index = args.indexOf(name);
  if (index === -1) {
    return null;
  }
  return args[index + 1] || null;
}

function normalizeOutput(output) {
  return output
    .replace(/\r\n/g, '\n')
    .replace(
      /[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}/gi,
      '<uuid>'
    )
    .replace(/\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}\.\d{3}/g, '<timestamp>')
    .replace(/^(│ duration +)\d+\.\d{1,3}s$/gm, '$1<duration>')
    .replace(/^│ log {7}.+$/gm, '│ log       <log-path>');
}

assert.equal(
  normalizeOutput(
    '│ duration  1.500s\n│ duration  15.00s\n│ duration  150.0s\n15.00s\n'
  ),
  '│ duration  <duration>\n│ duration  <duration>\n│ duration  <duration>\n15.00s\n'
);

function assertReferenceExists(reference) {
  const filePath = join(root, reference.file);
  if (!existsSync(filePath)) {
    throw new Error(`Missing referenced documentation file: ${reference.file}`);
  }
  const content = readFileSync(filePath, 'utf8');
  if (!content.includes(reference.text)) {
    throw new Error(
      `Documentation reference not found for ${reference.file}: ${reference.text}`
    );
  }
}

function commandForImplementation(implementation) {
  if (implementation === 'js') {
    return {
      command: process.execPath,
      prefix: [join(root, 'js/src/bin/cli.js')],
    };
  }

  if (implementation === 'rust') {
    const exe = process.platform === 'win32' ? 'start.exe' : 'start';
    const candidates = rustBinary
      ? [resolve(rustBinary)]
      : [
          join(root, 'rust/target/release', exe),
          join(root, 'rust/target/debug', exe),
        ];
    const binary = candidates.find((candidate) => existsSync(candidate));
    if (!binary) {
      throw new Error(
        'Rust binary not found. Run `cargo build` or `cargo build --release` first.'
      );
    }
    return { command: binary, prefix: [] };
  }

  throw new Error(`Unknown implementation: ${implementation}`);
}

function runCommand(implementation, argv, context, stdin) {
  const { command, prefix } = commandForImplementation(implementation);
  const result = spawnSync(command, [...prefix, ...argv], {
    ...context,
    encoding: 'utf8',
    input: stdin,
  });
  return checkedStdout(result, `${implementation} ${JSON.stringify(argv)}`);
}

function checkedStdout(result, label) {
  if (result.error) {
    throw result.error;
  }
  if (result.status !== 0) {
    throw new Error(
      `${label} failed: exit ${result.status}\n${result.stdout}\n${result.stderr}`
    );
  }
  return result.stdout;
}

function runExampleScript(implementation, context, script, extraEnv) {
  const { command, prefix } = commandForImplementation(implementation);
  const launcher = 'start-doc-example';
  const wrapper = prefix.length
    ? 'exec "$START_DOC_RUNTIME" "$START_DOC_ENTRYPOINT" "$@"'
    : 'exec "$START_DOC_RUNTIME" "$@"';
  writeFileSync(join(context.cwd, launcher), `#!/bin/sh\n${wrapper}\n`, {
    mode: 0o700,
  });
  const result = spawnSync('bash', [join(root, script)], {
    ...context,
    encoding: 'utf8',
    env: {
      ...context.env,
      ...extraEnv,
      PATH: [context.cwd, context.env.PATH].join(delimiter),
      START: launcher,
      START_BIN: launcher,
      START_CLI: launcher,
      START_DOC_RUNTIME: command,
      START_DOC_ENTRYPOINT: prefix[0] ?? '',
    },
  });
  return checkedStdout(result, `${implementation} ${script}`);
}

function runExample(example, implementation, run) {
  const commandSpec = example.commands?.[implementation];
  if (!commandSpec) {
    return;
  }

  const actual = normalizeOutput(run(commandSpec.argv, commandSpec.stdin));
  const expected = example.expectedNormalizedStdout;
  if (actual !== expected) {
    throw new Error(
      `${example.id} output mismatch for ${implementation}\n\nExpected:\n${expected}\nActual:\n${actual}`
    );
  }
}

function verifyExecutionList(argv, run) {
  assert.deepEqual(JSON.parse(run(argv)), { count: 0, executions: [] });
  assert.equal(
    run(['--list']).trimEnd(),
    'executions\n  count 0\n  records ()'
  );
  assert.match(
    run(['--', 'echo', 'doc-list-fixture']),
    /^doc-list-fixture\r?$/m
  );

  const { count, executions } = JSON.parse(run(argv));
  assert.equal(count, 1);
  assert.equal(executions.length, 1);
  const [record] = executions;
  assert.equal(record.command, 'echo doc-list-fixture');
  assert.equal(record.status, 'executed');
  assert.equal(record.exitCode, 0);

  const { uuid } = record;
  assert.match(uuid, /^[0-9a-f-]{36}$/);
  const list = run(['--list']);
  assert.ok(list.startsWith(`executions\n  count 1\n  records\n    ${uuid}\n`));
  assert.match(list, /^ {6}command "echo doc-list-fixture"$/m);
  assert.match(list, /^ {6}status executed$/m);
  assert.equal(
    run(['--list', '--running']).trimEnd(),
    'executions\n  count 0\n  records ()'
  );

  const status = run(['--status', uuid, '--output-format', 'links-notation']);
  assert.ok(status.startsWith(`${uuid}\n`));
  assert.ok(status.split('\n').includes(`  uuid ${uuid}`));
  assert.match(status, /^ {2}command "echo doc-list-fixture"$/m);
  assert.match(status, /^ {2}status executed$/m);
}

function verifyPipeExamples(run) {
  const file = 'docs/EXAMPLES.md';
  const pipeline = 'printf "%s\\n" "quoted pipeline" | cat';
  assertReferenceExists({ file, text: "printf 'from stdin\\n' | $ cat" });
  assertReferenceExists({ file, text: `$ '${pipeline}'` });
  assertReferenceExists({ file: 'docs/USAGE.md', text: `$ '${pipeline}'` });
  assert.match(run(['cat'], 'from stdin\n'), /^from stdin\r?$/m);
  assert.match(run([pipeline]), /^quoted pipeline\r?$/m);
}

function verifyArgumentExamples(implementation, context) {
  const home = '/start-example-home';
  const run = (argv) =>
    runCommand(implementation, argv, {
      ...context,
      env: { ...context.env, HOME: home, START_DISABLE_TRACKING: '1' },
    });
  const usage = 'docs/USAGE.md';
  const bunExample = `$ bun -e "console.log('hi')"`;
  assertReferenceExists({ file: 'README.md', text: bunExample });
  const examples = [
    [
      "$ printf '<%s>\\n' -- 'a b' ''",
      ['printf', '<%s>\\n', '--', 'a b', ''],
      /^<-->\r?\n<a b>\r?\n<>\r?$/m,
    ],
    [bunExample, ['bun', '-e', "console.log('hi')"], /^hi\r?$/m],
    ['$ echo "a  b"', ['echo', 'a  b'], /^a {2}b\r?$/m],
    ["$ bash -c 'echo $((1+1))'", ['bash', '-c', 'echo $((1+1))'], /^2\r?$/m],
    ["$ 'echo $HOME'", ['echo $HOME'], /^\/start-example-home\r?$/m],
    ["$ echo '$HOME'", ['echo', '$HOME'], /^\$HOME\r?$/m],
  ];
  for (const [text, argv, expected] of examples) {
    assertReferenceExists({ file: usage, text });
    assert.match(run(argv), expected);
  }
  const pipeline = 'echo "$HOME" | wc -c';
  assertReferenceExists({ file: 'docs/PIPES.md', text: `$ '${pipeline}'` });
  const expectedSize = new RegExp(
    ['^ *', home.length + 1, '\\r?$'].join(''),
    'm'
  );
  assert.match(run([pipeline]), expectedSize);
  const redirected = 'echo "data" > output.txt';
  const combined = 'sh -c "echo warning >&2" 2>&1 | tee test.log';
  for (const [script, file, expected] of [
    [redirected, 'output.txt', 'data\n'],
    [combined, 'test.log', 'warning\n'],
  ]) {
    assertReferenceExists({ file: usage, text: `$ '${script}'` });
    run([script]);
    assert.equal(readFileSync(join(context.cwd, file), 'utf8'), expected);
  }
  for (const [script, expected] of [
    ['cat < output.txt', /^data\r?$/m],
    ['test -f output.txt && cat output.txt', /^data\r?$/m],
    ['false || echo "fallback succeeded"', /^fallback succeeded\r?$/m],
    ['printf "<%s>\\n" *.txt', /^<output\.txt>\r?$/m],
    ['sleep 0.1 && echo "done" &', /^done\r?$/m],
  ]) {
    assertReferenceExists({ file: usage, text: `$ '${script}'` });
    assert.match(run([script]), expected);
  }
  const literalGlob = "printf '<%s>\\n' \\*.txt";
  assertReferenceExists({ file: usage, text: `$ ${literalGlob}` });
  assert.match(run(['printf', '<%s>\\n', '*.txt']), /^<\*\.txt>\r?$/m);
  const quotedText = "hello 'world'";
  const quotedScript = `echo "${quotedText}"`;
  assertReferenceExists({
    file: usage,
    text: `$ ${JSON.stringify(quotedScript)}`,
  });
  assert.match(run([quotedScript]), /^hello 'world'\r?$/m);
  assertReferenceExists({
    file: 'docs/PIPES.md',
    text: `echo "${quotedText}" | $ cat`,
  });
  assert.match(
    runCommand(implementation, ['cat'], context, `${quotedText}\n`),
    /^hello 'world'\r?$/m
  );
  const help = run([]);
  for (const example of [
    '--isolated-user -- whoami',
    '--isolated-user --keep-user -- whoami',
    '--session-id <uuid> --append-attempt -- bun test',
    '--continues <uuid> -- bun test',
  ]) {
    assert.ok(help.includes(example), example);
  }
  console.log(
    `${implementation}: verified documented argument boundaries, redirection, logic, and expansion`
  );
}

function withExampleTools(context) {
  const bin = join(context.cwd, 'bin');
  mkdirSync(bin);
  for (const executable of ['npm', 'git', 'pip']) {
    writeFileSync(
      join(bin, executable),
      [
        '#!/bin/sh',
        'printf "doc-tool <%s>" "${0##*/}"',
        'printf " <%s>" "$@"',
        "printf '\\n'",
        '',
      ].join('\n'),
      { mode: 0o700 }
    );
  }
  writeFileSync(
    join(bin, 'gh'),
    '#!/bin/sh\nexec "$START_DOC_RUNTIME" "$START_DOC_GH_FIXTURE" "$@"\n',
    { mode: 0o700 }
  );
  return {
    ...context,
    env: {
      ...context.env,
      PATH: [bin, context.env.PATH].join(delimiter),
      START_DOC_RUNTIME: process.execPath,
      START_DOC_GH_FIXTURE: join(root, 'js/test/fixtures/fake-upload-gh.mjs'),
    },
  };
}

function verifyAliasExamples(implementation, context) {
  const userRules = join(context.cwd, '.empty-substitutions.lino');
  writeFileSync(userRules, '');
  const aliasContext = {
    ...context,
    env: {
      ...context.env,
      START_DISABLE_SUBSTITUTIONS: '0',
      START_DISABLE_TRACKING: '1',
      START_SUBSTITUTIONS_PATH: userRules,
    },
  };
  const readme = readFileSync(join(root, 'README.md'), 'utf8').split('\n');
  for (const [phrase, command] of manifest.aliases) {
    assert.ok(
      readme.some((line) => {
        const [example, expansion] = line.split('# -> ');
        return example.trimEnd() === `$ ${phrase}` && expansion === command;
      }),
      `Documented alias changed for ${phrase}`
    );
    const output = runCommand(implementation, phrase.split(' '), aliasContext);
    const lines = output.trimEnd().split(/\r?\n/);
    const [executable, ...argv] = command.split(' ');
    switch (executable) {
      case 'ls':
        assert.ok(
          lines.some((line) =>
            /^-\S+ .+ \.empty-substitutions\.lino$/.test(line)
          )
        );
        break;
      case 'pwd':
        assert.ok(lines.includes(realpathSync(context.cwd)));
        break;
      case 'mkdir':
        assert.ok(statSync(join(context.cwd, argv.at(-1))).isDirectory());
        break;
      default:
        assert.ok(
          lines.includes(
            `doc-tool ${[executable, ...argv].map((arg) => `<${arg}>`).join(' ')}`
          ),
          `${implementation} produced the wrong argument vector for ${phrase}\n${output}`
        );
    }
  }
  console.log(
    `${implementation}: verified ${manifest.aliases.length} documented aliases`
  );
}

function verifyExecutionHistory(implementation, context) {
  const [launch, rename, follow, status] = manifest.executionHistory;
  for (const argv of manifest.executionHistory) {
    assertReferenceExists({ file: 'README.md', text: `$ ${argv.join(' ')}` });
  }
  const run = (argv) => runCommand(implementation, argv, context);
  const firstId = launch[1];
  const name = rename[2];
  assert.match(run(launch), /^documented Bun test ran\r?$/m);
  assert.match(run(rename), /Renamed execution/);
  assert.match(run(follow), /^documented Bun test ran\r?$/m);
  const record = JSON.parse(run([...status, '--output-format', 'json']));
  assert.equal(record.uuid, firstId);
  assert.deepEqual(record.aliases, [firstId, name]);
  assert.equal(record.chain.length, 2);
  const [first, second] = record.chain;
  assert.equal(first, firstId);
  assert.notEqual(first, second);
  const continuation = JSON.parse(
    run(['--status', second, '--output-format', 'json'])
  );
  assert.equal(continuation.continues, firstId);
  assert.equal(continuation.status, 'executed');
  assert.ok(run(status).split('\n').includes('  aliases'));
  console.log(`${implementation}: verified the documented execution history`);
  const uploaded = captureUpload(implementation, context, [
    '--upload-log',
    name,
  ]);
  const events = uploaded
    .split('\n')
    .filter((line) => line.startsWith('[Start Command Lifecycle] '))
    .map((line) => JSON.parse(line.slice('[Start Command Lifecycle] '.length)))
    .filter(({ event }) => event === 'continuation');
  assert.deepEqual(
    events.map(({ uuid }) => uuid),
    [first, second]
  );
}

function verifyAppendAttempt(run, implementation) {
  for (const reference of manifest.appendAttemptReferences) {
    assertReferenceExists(reference);
  }
  const id = '22900000-0000-4000-8000-000000000001';
  const launch = ['--session-id', id];
  const status = () =>
    JSON.parse(run(['--status', id, '--output-format', 'json']));
  assert.match(
    run([...launch, '--', 'echo', 'first-doc-attempt']),
    /^first-doc-attempt\r?$/m
  );
  const initial = status();
  const offset = statSync(initial.logPath).size;
  assert.match(
    run([
      ...launch,
      '--append-attempt',
      '--',
      'sh',
      '-c',
      'echo second-doc-attempt "$START_ATTEMPT"',
    ]),
    /^second-doc-attempt 2\r?$/m
  );
  const appended = status();
  assert.equal(appended.uuid, id);
  assert.equal(appended.logPath, initial.logPath);
  assert.equal(appended.attempt.number, 2);
  assert.equal(appended.attempt.mode, 'append-attempt');
  assert.equal(appended.attempt.logOffset, offset);
  assert.equal(appended.attemptHistory.length, 1);
  const log = readFileSync(initial.logPath);
  assert.match(log.subarray(0, offset).toString(), /^first-doc-attempt\r?$/m);
  assert.match(log.subarray(offset).toString(), /^second-doc-attempt 2\r?$/m);
  console.log(`${implementation}: verified the documented appended attempt`);
}

function captureUpload(implementation, context, argv) {
  const capture = mkdtempSync(join(context.cwd, 'upload-'));
  const output = runCommand(implementation, argv, {
    ...context,
    env: {
      ...context.env,
      GH_CONFIG_DIR: capture,
      GH_UPLOAD_BRANCH: 'main',
      GH_UPLOAD_DRY_MODE: 'false',
      GH_UPLOAD_REPOSITORY: 'octocat/private-logs',
      START_SENSITIVE_DATA_SANITIZER: join(
        root,
        'js/node_modules/.bin/sensitive-data-sanitizer'
      ),
      UPLOAD_CAPTURE: capture,
    },
  });
  assert.match(
    output,
    /^Uploaded log: https:\/\/github\.com\/octocat\/private-logs\/blob\/main\/start-upload-/m
  );
  const parts = readdirSync(capture)
    .filter((name) => /^part-\d+\.log$/.test(name))
    .sort();
  assert.ok(parts.length > 0);
  assert.match(
    readFileSync(join(capture, 'README.md'), 'utf8'),
    /This upload contains/
  );
  return parts
    .map((name) => readFileSync(join(capture, name), 'utf8'))
    .join('');
}

function verifyLogUpload(implementation, context) {
  const argv = manifest.uploadLog;
  assertReferenceExists({ file: 'README.md', text: `$ ${argv.join(' ')}` });
  const id = argv[1];
  const token = ['gh', 'p_', 'a'.repeat(36)].join('');
  const payload = `GITHUB_TOKEN=${token}`;
  runCommand(
    implementation,
    ['--session-id', id, '--', 'echo', payload],
    context
  );
  const { logPath } = JSON.parse(
    runCommand(
      implementation,
      ['--status', id, '--output-format', 'json'],
      context
    )
  );
  const before = readFileSync(logPath, 'utf8');
  assert.ok(before.includes(payload));
  const uploaded = captureUpload(implementation, context, argv);
  assert.match(uploaded, /^GITHUB_TOKEN=\[REDACTED\]\r?$/m);
  assert.ok(!uploaded.includes(token));
  assert.equal(readFileSync(logPath, 'utf8'), before);
  console.log(
    `${implementation}: verified the documented private and continuation log uploads`
  );
}

async function verifyNamedScreen(run, context, implementation) {
  const name = `start-doc-${implementation}-${process.pid}`;
  const status = () =>
    JSON.parse(run(['--status', name, '--output-format', 'json']));

  try {
    run([
      '--isolated',
      'screen',
      '--session',
      name,
      '--detached',
      '--',
      'sh',
      '-c',
      'sleep 5; exit 7',
    ]);
    const running = status();
    assert.equal(running.status, 'executing');
    const list = run(['--list']);
    assert.ok(list.includes('  count 2\n'));
    assert.ok(list.includes(`    ${running.uuid}\n`));
    assert.match(list, /^ {6}status executing$/m);
    assert.match(list, /^ {6}status executed$/m);

    let completed = running;
    for (
      let attempt = 0;
      attempt < 30 && completed.status === 'executing';
      attempt++
    ) {
      await Bun.sleep(200);
      completed = status();
    }
    assert.equal(completed.uuid, running.uuid);
    assert.equal(completed.status, 'executed');
    assert.equal(completed.exitCode, 7);
    console.log(
      `${implementation}: verified active and completed named Screen status`
    );
  } finally {
    spawnSync('screen', ['-S', name, '-X', 'quit'], context);
  }
}

async function verifyIsolationLifecycle(implementation, context) {
  for (const { reference, message } of manifest.isolationLifecycle) {
    assertReferenceExists({ file: 'README.md', text: reference });
    assertReferenceExists({ file: 'README.md', text: `# Session ${message}` });
  }
  const sockets = mkdtempSync('/tmp/start-doc-mux-');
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
  const probe = (file, argv) =>
    spawnSync(file, argv, { ...scoped, encoding: 'utf8' });
  try {
    for (const backend of ['screen', 'tmux', 'docker']) {
      for (const { argv, message } of manifest.isolationLifecycle) {
        const keepAlive = argv.includes('-k');
        const name = `start-doc-${backend}-${process.pid}-${Number(keepAlive)}`;
        const extra = backend === 'docker' ? ['--image', 'alpine:3.23'] : [];
        const cleanup = {
          screen: ['-S', name, '-X', 'quit'],
          tmux: ['kill-session', '-t', `=${name}`],
          docker: ['rm', '-f', name],
        };
        try {
          const output = runCommand(
            implementation,
            [
              '-i',
              backend,
              '-d',
              '--session',
              name,
              ...extra,
              ...argv.slice(3),
            ],
            scoped
          );
          assert.match(output, /^│ mode +detached$/m);
          const log = output.match(/^│ log +(.+)$/m)?.[1];
          assert.ok(log, output);
          const resource = backend === 'docker' ? 'Container' : 'Session';
          assert.ok(
            readFileSync(log, 'utf8').includes(`${resource} ${message}`)
          );
          let state;
          let finished = false;
          for (let attempt = 0; attempt < 50; attempt++) {
            const contents = existsSync(log) ? readFileSync(log, 'utf8') : '';
            finished = /^hello\r?$/m.test(contents);
            if (backend === 'screen') {
              const sessions = probe('screen', ['-ls', name]);
              state = (sessions.stdout ?? '').includes(`.${name}`);
            } else if (backend === 'tmux') {
              state =
                probe('tmux', ['has-session', '-t', `=${name}`]).status === 0;
            } else {
              const container = probe('docker', [
                'inspect',
                '--format',
                '{{.State.Running}} {{.Config.OpenStdin}} {{.Config.Tty}}',
                name,
              ]);
              state = container.status === 0;
              if (
                !state &&
                !/No such (?:object|container)/i.test(container.stderr)
              ) {
                throw new Error(container.error?.message ?? container.stderr);
              }
              if (state && keepAlive) {
                state = container.stdout.trim() === 'true true true';
              }
            }
            if (finished && state === keepAlive) {
              break;
            }
            await Bun.sleep(200);
          }
          assert.ok(finished, `Missing ${backend} command output in ${log}`);
          assert.equal(
            state,
            keepAlive,
            `${implementation} ${backend} ${name}`
          );
          console.log(
            `${implementation}: ${backend} ${keepAlive ? 'stays alive with -k' : 'cleans up by default'} and saves command output`
          );
        } finally {
          probe(backend, cleanup[backend]);
        }
      }
    }
  } finally {
    probe('tmux', ['kill-server']);
    rmSync(sockets, { recursive: true, force: true });
  }
}

async function verifyExecutionControls(implementation, context) {
  const commands = manifest.executionControls;
  const cliCommand = commandForImplementation(implementation);
  for (const argv of Object.values(commands)) {
    const cli = argv.map((arg) => (arg.includes(' ') ? `"${arg}"` : arg));
    assertReferenceExists({ file: 'README.md', text: `$ ${cli.join(' ')}\n` });
  }
  const stopTimeout = '120';
  assertReferenceExists({
    file: 'README.md',
    text: `$ -i docker -d --stop-timeout ${stopTimeout} -- my-task-with-cleanup\n`,
  });

  const name = commands.attach[1];
  const id = commands.stop[1];
  const owner = `start-doc-${process.pid}-${implementation}`;
  const scoped = {
    ...context,
    env: {
      ...context.env,
      START_APP_FOLDER: join(context.cwd, 'controls'),
      START_DOCKER_STOP_TIMEOUT: '5',
    },
  };
  const run = (argv) => runCommand(implementation, argv, scoped);
  const docker = (argv) =>
    spawnSync('docker', argv, { ...scoped, encoding: 'utf8' });
  const inspect = (format) =>
    checkedStdout(
      docker(['inspect', '--format', format, name]),
      `inspect ${name}`
    ).trim();
  const status = () =>
    JSON.parse(run(['--status', id, '--output-format', 'json']));
  const report = (argv, pattern) => assert.match(run(argv), pattern);
  const existing = docker(['inspect', '--type', 'container', name]);
  assert.match(existing.stderr ?? '', /No such (?:object|container)/i);

  try {
    const childScript = [
      'trap "exit 0" TERM',
      'echo preserved > /start-doc-control-state',
      'for ((i = 0; i < 60; i++)); do',
      '  echo control-ready',
      '  if read -r -t 1 line; then',
      '    if [[ "$line" == doc-fail ]]; then echo "read escape sequence" >&2; exit 1; fi',
      '    printf "received %s\\n" "$line"',
      '  fi',
      'done',
    ].join('\n');
    run([
      '-i',
      'docker',
      '-d',
      '--stop-timeout',
      stopTimeout,
      '-k',
      '--keep-container',
      '--label',
      `start-doc.owner=${owner}`,
      '--image',
      'ubuntu:latest',
      '--session-id',
      id,
      '--session',
      name,
      '--',
      'exec',
      'bash',
      '-c',
      childScript,
    ]);
    const container = inspect('{{.Id}}');
    const initialPid = inspect('{{.State.Pid}}');
    assert.equal(inspect('{{.Config.StopTimeout}}'), stopTimeout);
    assert.equal(status().options.stopTimeout, Number(stopTimeout));

    const paused = run(commands.pause);
    assert.match(paused, /^ {2}status paused$/m);
    assert.match(paused, /^ {2}pausedBy hive-mind$/m);
    assert.match(paused, /^ {2}pauseReason "?rate limit"?$/m);
    assert.equal(inspect('{{.State.Paused}}'), 'true');
    assert.equal(status().paused, true);
    report(commands.unpause, /^ {2}status unpaused$/m);
    assert.equal(inspect('{{.State.Paused}}'), 'false');
    assert.equal(inspect('{{.State.Pid}}'), initialPid);
    assert.equal(status().paused, false);

    const attached = await withAttachedTerminal(
      cliCommand,
      scoped,
      commands.attach,
      async (terminal, read) => {
        await waitForOutput(read, /control-ready/);
        terminal.write('doc-input\n');
        await waitForOutput(read, /received doc-input/);
        terminal.write('\x10\x11');
      }
    );
    assert.match(attached, /^ {2}method DOCKER_ATTACH$/m);
    assert.equal(inspect('{{.Id}}'), container);
    assert.equal(inspect('{{.State.Pid}}'), initialPid);
    assert.equal(inspect('{{.State.Running}}'), 'true');
    const stopped = run(commands.stop);
    assert.match(stopped, /^ {2}status signal-sent$/m);
    assert.match(stopped, /^ {2}stopTimeout 120$/m);
    assert.equal(inspect('{{.State.Running}}'), 'false');
    assert.equal(inspect('{{.State.ExitCode}}'), '0');

    report(commands.resume, /^ {2}mode docker-start$/m);
    assert.equal(inspect('{{.Id}}'), container);
    assert.equal(inspect('{{.Config.StopTimeout}}'), stopTimeout);
    assert.equal(status().status, 'executing');
    assert.equal(status().options.stopTimeout, Number(stopTimeout));
    report(commands.resumeAll, /^ {4}action reattached$/m);

    const followed = await withAttachedTerminal(
      cliCommand,
      scoped,
      commands.readOnly,
      async (_, read) => {
        await waitForOutput(read, /control-ready/);
        report(commands.stopWithTimeout, /^ {2}stopTimeout 120$/m);
      }
    );
    assert.match(followed, /^ {2}method DOCKER_LOG_FOLLOW$/m);
    assert.match(followed, /^ {2}readOnly true$/m);
    assert.equal(inspect('{{.State.Running}}'), 'false');
    assert.equal(inspect('{{.State.ExitCode}}'), '0');

    report(commands.resume, /^ {2}mode docker-start$/m);
    const failed = await withAttachedTerminal(
      cliCommand,
      scoped,
      commands.attach,
      async (terminal, read) => {
        await waitForOutput(read, /control-ready/);
        terminal.write('doc-fail\n');
      },
      1
    );
    assert.match(failed, /read escape sequence/);
    assert.equal(inspect('{{.State.ExitCode}}'), '1');

    report(commands.resumeWithCommand, /^ {2}command bash$/m);
    assert.equal(inspect('{{.Id}}'), container);
    assert.equal(
      checkedStdout(
        docker(['exec', name, 'cat', '/start-doc-control-state']),
        'read preserved container state'
      ).trim(),
      'preserved'
    );
    report(commands.terminate, /^ {2}status terminated$/m);
    assert.equal(inspect('{{.State.ExitCode}}'), '137');
    console.log(
      `${implementation}: verified pause, unpause, attach and detach, read-only attach, stop, timed stop, resume, replacement command, resume-all, and terminate`
    );
  } finally {
    const tag = docker([
      'inspect',
      '--format',
      '{{index .Config.Labels "start-doc.owner"}}',
      name,
    ]);
    if (tag.stdout?.trim() === owner) {
      docker(['unpause', name]);
      docker(['rm', '-f', name]);
    }
  }
}

async function verifyParseOnly(example) {
  if (!example.parseOnly) {
    return;
  }

  const { parseArgs } = await import('../js/src/lib/args-parser.js');
  const parsed = parseArgs(example.parseOnly.argv);
  const expected = example.parseOnly.expected || {};

  for (const [key, value] of Object.entries(expected)) {
    const actual =
      key === 'command' ? parsed.command : parsed.wrapperOptions[key];
    if (actual !== value) {
      throw new Error(
        `${example.id} parse mismatch for ${key}: expected ${value}, got ${actual}`
      );
    }
  }

  if (example.parseOnly.requiresImage && !parsed.wrapperOptions.image) {
    throw new Error(`${example.id} expected parser to assign a Docker image`);
  }
}

for (const example of manifest.examples) {
  for (const reference of example.references || []) {
    assertReferenceExists(reference);
  }
  await verifyParseOnly(example);
}

for (const implementation of implementations) {
  const cwd = mkdtempSync(join(tmpdir(), 'start-doc-example-'));
  const context = {
    cwd,
    env: {
      ...Object.fromEntries(
        Object.entries(process.env).filter(([key]) => !key.startsWith('START_'))
      ),
      XDG_CONFIG_HOME: join(cwd, 'config'),
      START_APP_FOLDER: join(cwd, 'store'),
      START_DISABLE_AUTO_ISSUE: '1',
      START_DISABLE_LOG_UPLOAD: '1',
      START_DISABLE_SUBSTITUTIONS: '1',
      START_LOG_DIR: join(cwd, 'logs'),
      START_SHADOW_MODE: '0',
      START_TEMP_ROOT: join(cwd, 'temp'),
    },
  };
  const run = (argv, stdin) => runCommand(implementation, argv, context, stdin);
  try {
    const list = manifest.examples.find(({ id }) => id === 'status-json');
    verifyExecutionList(list.parseOnly.argv, run);
    console.log(
      `${implementation}: verified documented JSON list and default Links Notation queries`
    );
    if (args.includes('--named-screen-status')) {
      await verifyNamedScreen(run, context, implementation);
    }
    if (args.includes('--isolation-lifecycle')) {
      await verifyIsolationLifecycle(implementation, context);
    }
    if (args.includes('--execution-controls')) {
      await verifyExecutionControls(implementation, context);
    }
    if (args.includes('--docker-runtime')) {
      for (const reference of manifest.dockerRuntimeReferences) {
        assertReferenceExists(reference);
      }
      verifyDockerRuntime({
        implementation,
        context,
        run,
        cli: commandForImplementation(implementation),
      });
      verifyHardenedDockerExample({
        implementation,
        context,
        run: (argv, scoped) => runCommand(implementation, argv, scoped),
        assertReference: assertReferenceExists,
      });
      await verifyDockerRecovery({
        implementation,
        context,
        run,
        assertReference: assertReferenceExists,
      });
    }
    for (const example of manifest.examples) {
      runExample(example, implementation, run);
    }
    if (process.platform !== 'win32') {
      verifyDockerCliArguments({
        implementation,
        context,
        run: (argv, scoped) => runCommand(implementation, argv, scoped),
        assertReference: assertReferenceExists,
      });
      const workspace = await verifyWorkspaceExamples({
        implementation,
        context,
        run: (argv, scoped) => runCommand(implementation, argv, scoped),
        assertReference: assertReferenceExists,
        verifyMultiplexers: args.includes('--isolation-lifecycle'),
      });
      verifyPipeExamples(run);
      verifyArgumentExamples(implementation, context);
      const toolsContext = withExampleTools(context);
      verifyAliasExamples(implementation, toolsContext);
      verifyExecutionHistory(implementation, {
        ...toolsContext,
        cwd: workspace,
      });
      verifyAppendAttempt(run, implementation);
      verifyLogUpload(implementation, toolsContext);
      console.log(
        `${implementation}: verified documented stdin and quoted pipelines`
      );
    }
    if (args.includes('--docker-default-image')) {
      const { parseOnly } = manifest.examples.find(
        ({ id }) => id === 'docker-default-image'
      );
      assert.match(run(parseOnly.argv), /^hello from docker\r?$/m);
      console.log(
        `${implementation}: verified documented default Docker image`
      );
    }
    if (args.includes('--docker-box-js')) {
      const { parseOnly } = manifest.examples.find(
        ({ id }) => id === 'docker-box-js'
      );
      assert.match(run(parseOnly.argv), /^\d+\.\d+\.\d+\r?$/m);
      console.log(
        `${implementation}: verified documented Box image and Bun version`
      );
    }
    if (args.includes('--docker-box')) {
      const output = runExampleScript(
        implementation,
        context,
        'examples/docker-isolation-box.sh'
      );
      assert.match(output, /^\d+\.\d+\.\d+\r?$/m);
      assert.match(output, /^v\d+\.\d+\.\d+\r?$/m);
      assert.match(output, /^Python \d+\.\d+\.\d+\r?$/m);
      assert.match(output, /^rustc \d+\.\d+\.\d+ /m);
      console.log(
        `${implementation}: verified documented Box images and runtime versions`
      );
    }
    if (args.includes('--docker-resource-controls')) {
      const output = runExampleScript(
        implementation,
        context,
        'examples/docker-resource-controls.sh'
      );
      assert.match(output, /^bounded-container\r?$/m);
      assert.match(output, /^randomized-container\r?$/m);
      verifyDockerPercentages({
        implementation,
        context,
        run,
        assertReference: assertReferenceExists,
      });
      console.log(
        `${implementation}: verified documented Docker resource controls`
      );
    }
    if (args.includes('--formal-ai-list')) {
      const runtimeEnv = Object.fromEntries(
        Object.entries(process.env).filter(([key]) =>
          key.startsWith('START_FORMAL_AI_')
        )
      );
      const output = runExampleScript(
        implementation,
        context,
        'examples/formal-ai-list-files.sh',
        runtimeEnv
      );
      assert.match(output, /^### listing matches an independent ls -1A$/m);
      assert.match(output, /^### fixture unchanged/m);
      console.log(
        `${implementation}: verified documented Formal AI file listing`
      );
    }
  } finally {
    rmSync(cwd, { recursive: true, force: true });
  }
}

console.log(
  `Checked ${manifest.examples.length} documented example(s) for ${implementations.join(', ')}.`
);
