#!/usr/bin/env bun
// Run with the entry module of a temporary lino-arguments installation.
import assert from 'node:assert/strict';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { parseArgs } from '../../js/src/lib/args-parser.js';

const entry = process.argv[2];
assert.ok(entry, 'Pass the path to lino-arguments/src/index.js');
const { makeConfig } = await import(pathToFileURL(resolve(entry)).href);

function parseWithLino(args, haltAtCommand = false) {
  return makeConfig({
    argv: ['bun', 'start', ...args],
    includePositionals: true,
    env: { values: {} },
    lenv: { enabled: false },
    yargs: ({ yargs }) =>
      yargs
        .exitProcess(false)
        .help(false)
        .version(false)
        .parserConfiguration({
          'parse-positional-numbers': false,
          'halt-at-non-option': haltAtCommand,
        })
        .option('isolated', { type: 'string' })
        .option('detached', { type: 'boolean' }),
  });
}

const child = ['echo', '--detached', '--isolated', 'docker', '006', 'a b', ''];
const prefix = ['--isolated', 'screen'];
for (const separator of [[], ['--']]) {
  const argv = [...prefix, ...separator, ...child];
  const start = parseArgs(argv);
  const lino = parseWithLino(argv);
  const linoWithBoundary = parseWithLino(argv, true);
  assert.deepEqual(start.rawCommand, child);
  assert.equal(start.wrapperOptions.isolated, 'screen');
  assert.equal(start.wrapperOptions.detached, false);
  assert.deepEqual(linoWithBoundary.positionals, child);
  assert.equal(linoWithBoundary.isolated, 'screen');
  assert.equal(linoWithBoundary.detached, undefined);
  if (separator.length) {
    assert.deepEqual(lino.positionals, child);
    assert.equal(lino.isolated, 'screen');
    assert.equal(lino.detached, undefined);
  } else {
    assert.deepEqual(lino.positionals, ['echo', '006', 'a b', '']);
    assert.deepEqual(lino.isolated, ['screen', 'docker']);
    assert.equal(lino.detached, true);
  }
  console.log(
    JSON.stringify({
      argv,
      start: {
        child: start.rawCommand,
        isolated: start.wrapperOptions.isolated,
        detached: start.wrapperOptions.detached,
      },
      lino,
      linoWithBoundary,
    })
  );
}
