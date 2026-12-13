#!/usr/bin/env bun
import { Glob, Transpiler } from 'bun';
import { fileURLToPath } from 'node:url';

const root = new URL('..', import.meta.url);
const files = [
  'eslint.config.mjs',
  ...['scripts', 'js/src', 'js/test'].flatMap((directory) =>
    Array.from(
      new Glob(`${directory}/**/*.{js,mjs}`).scanSync({
        cwd: fileURLToPath(root),
      })
    )
  ),
].sort();
const parser = new Transpiler({ loader: 'js', target: 'bun' });

for (const path of files) {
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
