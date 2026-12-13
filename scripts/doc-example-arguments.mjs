import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { delimiter, join } from 'node:path';

const home = '/start-example-home';

export function verifyPipeExamples({ context, cli, assertReferenceExists }) {
  const cwd = join(context.cwd, 'pipe-examples');
  mkdirSync(cwd);
  const entrypoint = cli.prefix.length ? ' "$START_DOC_ENTRYPOINT"' : '';
  writeFileSync(
    join(cwd, '$'),
    `#!/bin/sh\nexec "$START_DOC_RUNTIME"${entrypoint} "$@"\n`,
    { mode: 0o700 }
  );
  writeFileSync(join(cwd, 'file.txt'), 'pattern\nerror\nerror again\n');
  const env = {
    ...context.env,
    HOME: home,
    PATH: [cwd, context.env.PATH].join(delimiter),
    START_DISABLE_TRACKING: '1',
    START_DOC_RUNTIME: cli.command,
    START_DOC_ENTRYPOINT: cli.prefix[0] ?? '',
  };
  const examples = 'docs/EXAMPLES.md';
  const pipes = 'docs/PIPES.md';
  const pipeline = `$ 'printf "%s\\n" "quoted pipeline" | cat'`;
  assertReferenceExists({ file: 'docs/USAGE.md', text: pipeline });
  const expectedSize = new RegExp(`^ *${home.length + 1}\\r?$`, 'm');
  const commands = [
    [examples, "printf 'from stdin\\n' | $ cat", /^from stdin\r?$/m],
    [examples, pipeline, /^quoted pipeline\r?$/m],
    [pipes, "$ 'cat file.txt | grep pattern | wc -l'", /^ *1\r?$/m],
    [pipes, `$ 'cat file.txt | grep "error" | wc -l'`, /^ *2\r?$/m],
    [pipes, `$ 'echo "hello 'world'"'`, /^hello world\r?$/m],
    [pipes, `$ "echo \\"hello 'world'\\""`, /^hello 'world'\r?$/m],
    [pipes, `echo "hello 'world'" | $ cat`, /^hello 'world'\r?$/m],
    [pipes, `$ 'echo "$HOME" | wc -c'`, expectedSize],
    [pipes, 'echo "$HOME" | $ wc -c', expectedSize],
  ];
  for (const [file, text, expected] of commands) {
    assertReferenceExists({ file, text });
    const result = spawnSync('bash', ['-o', 'pipefail', '-c', text], {
      cwd,
      env,
      encoding: 'utf8',
    });
    if (result.error) {
      throw result.error;
    }
    assert.equal(result.status, 0, `${text}\n${result.stderr}`);
    assert.match(result.stdout, expected, text);
  }
}

export function verifyArgumentExamples({
  implementation,
  context,
  runCommand,
  assertReferenceExists,
}) {
  const run = (argv) =>
    runCommand(argv, {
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
