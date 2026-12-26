// Compile only the negative fixture. No Cargo build, network or child execution.
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { spawnSync } from 'node:child_process';

const cwd = resolve(import.meta.dir, '../../rust');
const { lints } = Bun.TOML.parse(readFileSync(join(cwd, 'Cargo.toml'), 'utf8'));
const counts = {
  zombie_processes: 1,
  mem_forget: 1,
  let_underscore_future: 1,
  disallowed_methods: 3,
};
const flags = Object.keys(counts).map((rule) => {
  assert.equal(lints.clippy[rule], 'deny');
  return `-Dclippy::${rule}`;
});
const target = mkdtempSync(join(tmpdir(), 'start-resource-lint-'));
try {
  const run = spawnSync(
    'clippy-driver',
    [
      '--edition=2021',
      '--emit=metadata',
      '--error-format=json',
      '--out-dir',
      target,
      ...flags,
      join(import.meta.dir, 'rejected.rs'),
    ],
    { cwd, encoding: 'utf8', timeout: 20000 }
  );
  assert.ifError(run.error);
  assert.equal(run.status, 1);
  const found = {};
  for (const line of run.stderr.trim().split('\n')) {
    const diagnostic = JSON.parse(line);
    if (diagnostic.level === 'error' && diagnostic.code) {
      const rule = diagnostic.code.code.replace(/^clippy::/, '');
      found[rule] = (found[rule] ?? 0) + 1;
    }
  }
  assert.deepEqual(found, counts);
  console.log('Clippy rejected all six resource leaks.');
} finally {
  rmSync(target, { force: true, recursive: true });
}
