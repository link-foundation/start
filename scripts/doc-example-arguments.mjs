import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { delimiter, join } from 'node:path';

const home = '/start-example-home';

function preparePipeFixtures(cwd, env) {
  const receiver = [
    'printf "fixture %s" "${0##*/}"',
    'for arg in "$@"; do printf " <%s>" "$arg"; done',
    'printf "\\n"',
    'cat',
  ].join('\n');
  for (const command of [
    'agent',
    'analyzer',
    'handler',
    'processor',
    'reporter',
    'reviewer',
    'validator',
  ]) {
    writeFileSync(join(cwd, command), `#!/bin/sh\n${receiver}\n`, {
      mode: 0o700,
    });
  }
  writeFileSync(
    join(cwd, 'curl'),
    `#!/bin/sh
[ "$#" -eq 2 ] && [ "$1" = -s ] && [ "$2" = https://api.example.com/data ] || exit 64
cat data.json
`,
    { mode: 0o700 }
  );
  writeFileSync(join(cwd, 'data.json'), '{"items":["first","second"]}\n');
  writeFileSync(join(cwd, 'config.json'), '{"valid":true}\n');
  writeFileSync(join(cwd, 'file.txt'), 'pattern\nerror\nerror again\n');
  const git = (args) => {
    const result = spawnSync('git', args, { cwd, env, encoding: 'utf8' });
    if (result.error) {
      throw result.error;
    }
    assert.equal(result.status, 0, result.stderr);
  };
  git(['init', '-q']);
  git(['add', 'file.txt']);
  git([
    '-c',
    'user.name=Example Author',
    '-c',
    'user.email=author@example.invalid',
    '-c',
    'commit.gpgsign=false',
    'commit',
    '-qm',
    'example baseline',
  ]);
  writeFileSync(
    join(cwd, 'file.txt'),
    'pattern\nerror\nerror again\nreview me\n'
  );
}

export function verifyPipeExamples({ context, cli, assertReferenceExists }) {
  const cwd = join(context.cwd, 'pipe-examples');
  mkdirSync(cwd);
  const entrypoint = cli.prefix.length ? ' "$START_DOC_ENTRYPOINT"' : '';
  writeFileSync(
    join(cwd, '$'),
    `#!/bin/sh\nexec "$START_DOC_RUNTIME"${entrypoint} "$@"\n`,
    { mode: 0o700 }
  );
  const env = {
    ...context.env,
    GIT_CONFIG_GLOBAL: '/dev/null',
    GIT_CONFIG_NOSYSTEM: '1',
    HOME: home,
    PATH: [cwd, context.env.PATH].join(delimiter),
    START_DISABLE_TRACKING: '1',
    START_DOC_RUNTIME: cli.command,
    START_DOC_ENTRYPOINT: cli.prefix[0] ?? '',
  };
  delete env.GIT_DIR;
  delete env.GIT_WORK_TREE;
  delete env.GIT_INDEX_FILE;
  preparePipeFixtures(cwd, env);
  const examples = 'docs/EXAMPLES.md';
  const pipes = 'docs/PIPES.md';
  const usage = 'docs/USAGE.md';
  const pipeline = `$ 'printf "%s\\n" "quoted pipeline" | cat'`;
  const expectedSize = new RegExp(`^ *${home.length + 1}\\r?$`, 'm');
  const expectedWc = new RegExp(`^ *1 +1 +${home.length + 1}\\r?$`, 'm');
  const tableExamples = [`$ 'echo $HOME | wc'`, '$ "echo $HOME | wc"'];
  const commands = [
    [examples, "printf 'from stdin\\n' | $ cat", /^from stdin\r?$/m],
    [[examples, usage], pipeline, /^quoted pipeline\r?$/m],
    [pipes, "$ 'cat file.txt | grep pattern | wc -l'", /^ *1\r?$/m],
    [pipes, `$ 'cat file.txt | grep "error" | wc -l'`, /^ *2\r?$/m],
    [[pipes, usage], `$ 'echo "hello 'world'"'`, /^hello world\r?$/m],
    [[pipes, usage], `$ "echo \\"hello 'world'\\""`, /^hello 'world'\r?$/m],
    [pipes, `echo "hello 'world'" | $ cat`, /^hello 'world'\r?$/m],
    [pipes, `$ 'echo "$HOME" | wc -c'`, expectedSize],
    [pipes, 'echo "$HOME" | $ wc -c', expectedSize],
    [[pipes, usage], 'echo "hi" | $ agent', /^fixture agent\nhi$/m],
    [[pipes, usage], `$ 'echo "hi" | agent'`, /^fixture agent\nhi$/m],
    [
      pipes,
      '$ echo "hi" | agent',
      /^fixture agent\n│ session +[a-f0-9-]+\n[\s\S]*^hi$/m,
    ],
    [
      [pipes, usage],
      'echo "Explain this code" | $ agent',
      /^fixture agent\nExplain this code$/m,
    ],
    [
      [pipes, usage],
      'cat file.txt | $ processor',
      /^fixture processor\npattern\nerror\nerror again\nreview me$/m,
    ],
    [pipes, 'ls -la | $ analyzer', /^fixture analyzer\n[\s\S]* file\.txt$/m],
    [
      pipes,
      `cat data.json | jq '.items[]' | $ handler`,
      /^fixture handler\n"first"\n"second"$/m,
    ],
    [
      pipes,
      'echo "hello world" | $ processor',
      /^fixture processor\nhello world$/m,
    ],
    [
      pipes,
      'cat config.json | $ validator',
      /^fixture validator\n\{"valid":true\}$/m,
    ],
    [
      [pipes, usage],
      'git diff | $ reviewer',
      /^fixture reviewer\ndiff --git a\/file\.txt b\/file\.txt\n[\s\S]*^\+review me$/m,
    ],
    [
      pipes,
      'cat file.txt | grep "error" | $ reporter',
      /^fixture reporter\nerror\nerror again$/m,
    ],
    [pipes, 'echo "$HOME" | $ agent', /^fixture agent\n\/start-example-home$/m],
    [pipes, `$ 'echo $HOME | wc -c'`, expectedSize],
    [
      pipes,
      `curl -s https://api.example.com/data | jq '.items' | $ handler`,
      /^fixture handler\n\[\n {2}"first",\n {2}"second"\n\]$/m,
    ],
    [
      pipes,
      'echo "analyze this" | $ agent --verbose --format json',
      /^fixture agent <--verbose> <--format> <json>\nanalyze this$/m,
    ],
    ...tableExamples.map((text) => [
      pipes,
      text,
      expectedWc,
      text.replaceAll('|', '\\|'),
    ]),
  ];
  const usageCommands = [
    [`$ 'echo "hello" | wc -c'`, /^ *6\r?$/m],
    ['$ "echo $HOME | wc -c"', expectedSize],
    ['$ "echo \\$HOME | wc -c"', expectedSize],
    ['echo "hello" | $ grep "h"', /^hello\r?$/m],
    [
      'git log | $ reviewer',
      /^fixture reviewer\ncommit [a-f0-9]+\n[\s\S]*^ {4}example baseline$/m,
    ],
    ["$ 'cat file.txt | grep pattern'", /^pattern\r?$/m],
    ['$ echo "hello world"', /^hello world\r?$/m],
    ['$ echo "$HOME"', /^\/start-example-home\r?$/m],
    ["$ echo a '&&' echo b", /^a && echo b\r?$/m],
    [`$ $'echo "hello \\'world\\'"'`, /^hello 'world'\r?$/m],
  ];
  const documented = readFileSync(join(import.meta.dir, '..', pipes), 'utf8');
  const tested = new Set(commands.map(([, text]) => text));
  for (const [, block] of documented.matchAll(
    /^```bash\r?\n([\s\S]*?)^```/gm
  )) {
    for (const line of block.split(/\r?\n/).map((text) => text.trim())) {
      if (line && !line.startsWith('#')) {
        assert.ok(tested.has(line), `Missing pipe example test for ${line}`);
      }
    }
  }
  for (const [files, text, expected, reference = text] of [
    ...commands,
    ...usageCommands.map(([example, expected]) => [usage, example, expected]),
  ]) {
    for (const file of [files].flat()) {
      assertReferenceExists({ file, text: reference });
    }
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
  return commands.length + usageCommands.length;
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
  assert.equal(run(['--help']), help);
  assert.equal(run(['-h']), help);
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
