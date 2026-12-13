#!/usr/bin/env bun
import { Glob, Transpiler, YAML } from 'bun';
import { fileURLToPath } from 'node:url';

const root = new URL('..', import.meta.url);
const scan = (pattern) =>
  Array.from(new Glob(pattern).scanSync({ cwd: fileURLToPath(root) }), (path) =>
    path.replaceAll('\\', '/')
  );
const examplesAndProbes = new Set(scan('examples/**/*.{js,mjs,cjs}'));
for (const workflow of scan('.github/workflows/*.{yml,yaml}')) {
  const { jobs } = YAML.parse(await Bun.file(new URL(workflow, root)).text());
  for (const job of Object.values(jobs ?? {})) {
    for (const step of job.steps ?? []) {
      for (const match of (step.run ?? '').matchAll(
        /(?:^|[\s"'])(?:\.\/)?((?:examples|experiments)\/[\w./-]+\.[cm]?js)(?=$|[\s"';])/gm
      )) {
        examplesAndProbes.add(match[1]);
      }
    }
  }
}
const files = [
  ...[
    '*.{js,mjs,cjs}',
    'js/*.{js,mjs,cjs}',
    'scripts/**/*.{js,mjs,cjs}',
    'js/src/**/*.{js,mjs,cjs}',
    'js/test/**/*.{js,mjs,cjs}',
  ].flatMap(scan),
  ...examplesAndProbes,
].sort();
const parser = new Transpiler({ loader: 'js', target: 'bun' });

for (const path of files) {
  if (path.endsWith('.cjs')) {
    console.error(`${path}: use a native ES module`);
    process.exitCode = 1;
    continue;
  }
  try {
    const source = await Bun.file(new URL(path, root)).text();
    if (examplesAndProbes.has(path)) {
      const code = parser.transformSync(source);
      if (
        /\b(?:(?:require|createRequire)\s*\(|module\.exports\b|exports\.[\w$]+)/.test(
          code
        )
      ) {
        throw new Error('use native module imports and exports');
      }
    } else {
      parser.scan(source);
    }
  } catch (error) {
    console.error(`${path}: ${error.message}`);
    process.exitCode = 1;
  }
}

if (!process.exitCode) {
  console.log(`JavaScript syntax verified for ${files.length} files.`);
}
