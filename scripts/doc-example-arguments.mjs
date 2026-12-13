import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

export function verifyArgumentExamples({
  implementation,
  context,
  runCommand,
  assertReferenceExists,
}) {
  const home = '/start-example-home';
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
    runCommand(['cat'], context, `${quotedText}\n`),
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
