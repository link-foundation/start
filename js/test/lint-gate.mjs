// ESLint exits 0 when it finds only warnings, so `eslint .` let every
// warn-level rule (require-await) through CI unnoticed (issue #234). Each lint
// command CI and the pre-commit hook run must reject a warning-only file.
import { describe, expect, it } from 'bun:test';
import { spawnSync } from 'node:child_process';
import {
  copyFileSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const jsRoot = join(import.meta.dir, '..');
const eslint = join(jsRoot, 'node_modules', 'eslint', 'bin', 'eslint.js');
const pkg = JSON.parse(readFileSync(join(jsRoot, 'package.json'), 'utf8'));

// Prettier-clean, so the only finding is the require-await warning.
const warningOnly = 'export async function f() {\n  return 1;\n}\n';

/** Run an `eslint ...` command on stdin in place of the paths it lints. */
function lintWarningOnly(command, cwd, filename) {
  const args = /^(?:bunx --bun --no-install )?eslint\s+(.+)$/.exec(
    command.trim()
  );
  expect(args).not.toBeNull();
  const flags = args[1].split(/\s+/).filter((arg) => arg !== '.');
  return spawnSync(
    process.execPath,
    [eslint, ...flags, '--stdin', '--stdin-filename', filename],
    { cwd, input: warningOnly, encoding: 'utf8' }
  );
}

describe('lint gate', () => {
  it('enforces native ES modules and Bun test imports', () => {
    const root = mkdtempSync(join(tmpdir(), 'start-syntax-gate-'));
    try {
      mkdirSync(join(root, 'scripts'));
      mkdirSync(join(root, 'js', 'src'), { recursive: true });
      const script = join(root, 'scripts', 'check-js-syntax.mjs');
      copyFileSync(
        join(jsRoot, '..', 'scripts', 'check-js-syntax.mjs'),
        script
      );
      writeFileSync(
        join(root, 'js', 'src', 'module.mjs'),
        'export const x = 1;'
      );
      expect(spawnSync(process.execPath, [script]).status).toBe(0);

      writeFileSync(
        join(root, 'js', 'src', 'module.cjs'),
        'module.exports = 1;'
      );
      const result = spawnSync(process.execPath, [script], {
        encoding: 'utf8',
      });
      expect(result.stderr).toContain('module.cjs: use a native ES module');
      expect(result.status).toBe(1);

      rmSync(join(root, 'js', 'src', 'module.cjs'));
      mkdirSync(join(root, 'experiments'));
      writeFileSync(
        join(root, 'experiments', 'probe.mjs'),
        'const fs = require("node:fs");'
      );
      const probe = spawnSync(process.execPath, [script], { encoding: 'utf8' });
      expect(probe.stderr).toContain(
        'experiments/probe.mjs: use native module imports and exports'
      );
      expect(probe.status).toBe(1);

      rmSync(join(root, 'experiments', 'probe.mjs'));
      mkdirSync(join(root, 'examples'));
      writeFileSync(
        join(root, 'examples', 'example.js'),
        'module.exports = 1;'
      );
      const example = spawnSync(process.execPath, [script], {
        encoding: 'utf8',
      });
      expect(example.stderr).toContain(
        'examples/example.js: use native module imports and exports'
      );
      expect(example.status).toBe(1);

      rmSync(join(root, 'examples', 'example.js'));
      mkdirSync(join(root, 'js', 'test'));
      const testPath = join(root, 'js', 'test', 'probe.mjs');
      writeFileSync(testPath, 'import { test } from "node:test";');
      const nodeTest = spawnSync(process.execPath, [script], {
        encoding: 'utf8',
      });
      expect(nodeTest.stderr).toContain(
        'js/test/probe.mjs: use bun:test for repository tests'
      );
      expect(nodeTest.status).toBe(1);

      writeFileSync(testPath, 'import { test } from "bun:test";');
      expect(spawnSync(process.execPath, [script]).status).toBe(0);
    } finally {
      rmSync(root, { force: true, recursive: true });
    }
  });

  it('fails `bun run lint` on a warning', () => {
    const result = lintWarningOnly(pkg.scripts.lint, jsRoot, 'src/probe.mjs');
    expect(result.stdout).toContain('require-await');
    expect(result.status).toBe(1);
  });

  it('fails `bun run lint:scripts` on a warning', () => {
    const command = pkg.scripts['lint:scripts'].replace(/^cd \.\. && /, '');
    const result = lintWarningOnly(
      command,
      join(jsRoot, '..'),
      'scripts/probe.mjs'
    );
    expect(result.stdout).toContain('require-await');
    expect(result.status).toBe(1);
  });

  it('fails the pre-commit hook on a warning', () => {
    const [command] = pkg['lint-staged']['*.{js,mjs,cjs}'];
    const result = lintWarningOnly(
      command.replace(' --fix', ''),
      jsRoot,
      'src/probe.mjs'
    );
    expect(result.stdout).toContain('require-await');
    expect(result.status).toBe(1);
  });
});
