import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

/** Update the root version fields while keeping the resolved dependencies. */
export function syncNpmLockVersion(directory = '.') {
  const { name, version } = JSON.parse(
    readFileSync(join(directory, 'package.json'), 'utf8')
  );
  const lockPath = join(directory, 'package-lock.json');
  const lock = JSON.parse(readFileSync(lockPath, 'utf8'));
  const rootPackage = lock.packages?.[''];
  if (!name || !version || lock.name !== name || rootPackage?.name !== name) {
    throw new Error(`${lockPath} has no matching root entry for ${name}`);
  }
  if (lock.version !== version || rootPackage.version !== version) {
    lock.version = version;
    rootPackage.version = version;
    writeFileSync(lockPath, `${JSON.stringify(lock, null, 2)}\n`);
  }
}
