#!/usr/bin/env bun
import { Glob, Transpiler } from 'bun';
import { fileURLToPath } from 'node:url';

const root = new URL('..', import.meta.url);
const files = [
  ...[
    '*.{js,mjs,cjs}',
    'js/*.{js,mjs,cjs}',
    'scripts/**/*.{js,mjs,cjs}',
    'js/src/**/*.{js,mjs,cjs}',
    'js/test/**/*.{js,mjs,cjs}',
  ].flatMap((pattern) =>
    Array.from(
      new Glob(pattern).scanSync({
        cwd: fileURLToPath(root),
      })
    )
  ),
].sort();
const parser = new Transpiler({ loader: 'js', target: 'bun' });

for (const path of files) {
  if (path.endsWith('.cjs')) {
    console.error(`${path}: use a native ES module`);
    process.exitCode = 1;
    continue;
  }
  try {
    parser.scan(await Bun.file(new URL(path, root)).text());
  } catch (error) {
    console.error(`${path}: ${error.message}`);
    process.exitCode = 1;
  }
}

if (!process.exitCode) {
  console.log(`JavaScript syntax verified for ${files.length} files.`);
}
