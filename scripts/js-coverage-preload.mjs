import { randomUUID } from 'node:crypto';
import { readFileSync, renameSync, writeFileSync } from 'node:fs';
import { join, resolve, sep } from 'node:path';

const coverageDir = process.env.BUN_START_COVERAGE_DIR;
const sourceDir = resolve(import.meta.dir, '../js/src') + sep;
const report = join(coverageDir, 'hits', randomUUID());
const selected = process.env.BUN_START_COVERAGE_FILES;
const sourceFile = selected
  ? new RegExp(
      `^(${JSON.parse(selected)
        .map((name) => RegExp.escape(join(sourceDir, name)))
        .join('|')})$`
    )
  : new RegExp(['^', RegExp.escape(sourceDir), '.*\\.js$'].join(''));

Bun.plugin({
  name: 'Start source coverage',
  setup(builder) {
    builder.onLoad({ filter: sourceFile }, ({ path }) => ({
      contents: readFileSync(
        join(coverageDir, 'instrumented', path.slice(sourceDir.length)),
        'utf8'
      ),
      loader: 'js',
    }));
  },
});

export function flushCoverage() {
  const files = Object.entries(globalThis.__coverage__ ?? {}).filter(([path]) =>
    path.startsWith(sourceDir)
  );
  if (!files.length) {
    return;
  }
  const lineHits = Object.fromEntries(
    files.map(([path, coverage]) => [
      path.slice(sourceDir.length),
      Object.entries(coverage.s)
        .filter(([, hits]) => hits > 0)
        .map(([statement]) => statement),
    ])
  );
  try {
    writeFileSync(report, JSON.stringify(lineHits));
    renameSync(report, `${report}.json`);
  } catch (error) {
    // Detached helpers can exit after the coverage run ends and removes its directory.
    if (error.code !== 'ENOENT') {
      throw error;
    }
  }
}

process.once('exit', flushCoverage);
