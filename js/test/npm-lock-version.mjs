import { expect, test } from 'bun:test';
import {
  copyFileSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { syncNpmLockVersion } from '../../scripts/npm-lock-version.mjs';

test('release bumps only the package version in the committed npm lockfile', () => {
  const directory = mkdtempSync(join(tmpdir(), 'start-npm-lock-'));
  const manifestPath = join(directory, 'package.json');
  const lockPath = join(directory, 'package-lock.json');
  try {
    const manifest = JSON.parse(
      readFileSync(join(import.meta.dir, '../package.json'), 'utf8')
    );
    copyFileSync(join(import.meta.dir, '../package-lock.json'), lockPath);
    const previous = JSON.parse(readFileSync(lockPath, 'utf8'));
    expect(previous.version).toBe(manifest.version);
    expect(previous.packages[''].version).toBe(manifest.version);

    const version = `${manifest.version}-test.0`;
    writeFileSync(manifestPath, JSON.stringify({ ...manifest, version }));
    syncNpmLockVersion(directory);
    const expected = {
      ...previous,
      version,
      packages: {
        ...previous.packages,
        '': { ...previous.packages[''], version },
      },
    };
    expect(JSON.parse(readFileSync(lockPath, 'utf8'))).toEqual(expected);
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});
