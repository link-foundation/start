#!/usr/bin/env bun
/** Pin upstream semantic translation; the published 0.46.0 lacks selfTranslate. */
import { mkdirSync, readFileSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('..', import.meta.url));
const config = JSON.parse(
  readFileSync(resolve(root, 'parity/translation.json'))
);
const destination = resolve(root, '.translation/meta-language');
mkdirSync(destination, { recursive: true });
const run = (program, args, cwd = destination) => {
  if (process.env.PARITY_VERBOSE === '1') {
    console.log(`[translation] ${program} ${args.join(' ')}`);
  }
  execFileSync(program, args, { cwd, stdio: 'inherit' });
};
run('git', ['init', '--quiet']);
// A named remote lets Git fetch only the selected blobs during checkout.
// The upstream archive includes unrelated evidence and other language trees.
run('git', ['config', 'remote.upstream.url', config.repository]);
run('git', ['sparse-checkout', 'set', '--cone', 'js/src']);
run('git', [
  'fetch',
  '--quiet',
  '--depth',
  '1',
  '--filter=blob:none',
  'upstream',
  config.revision,
]);
run('git', ['checkout', '--quiet', '--detach', config.revision]);
run(
  'bun',
  ['install', '--production', '--frozen-lockfile'],
  resolve(destination, 'js')
);
console.log(`Prepared meta-language ${config.revision}`);
