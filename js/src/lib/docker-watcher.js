/** A PID is only a lookup hint. Verify the completion shell's own argument. */
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { atomicWrite } from './atomic-write.js';
import { DEFAULT_APP_FOLDER } from './execution-store.js';
import { LockManager } from './store-lock.js';

function digest(value) {
  return createHash('sha256').update(value).digest('hex');
}

function matchesWatcher(file, marker) {
  try {
    const pid = Number(fs.readFileSync(file, 'utf8'));
    if (!Number.isSafeInteger(pid) || pid <= 0 || pid > 2147483647) {
      return false;
    }
    process.kill(pid, 0);
    if (process.platform === 'linux') {
      const argv = fs.readFileSync(`/proc/${pid}/cmdline`, 'utf8').split('\0');
      return argv[1] === '-c' && argv[3] === marker;
    }
    const command =
      process.platform === 'win32'
        ? [
            'powershell.exe',
            [
              '-NoProfile',
              '-Command',
              `(Get-CimInstance Win32_Process -Filter 'ProcessId=${pid}').CommandLine`,
            ],
          ]
        : ['ps', ['-ww', '-p', String(pid), '-o', 'args=']];
    const result = spawnSync(...command, { encoding: 'utf8' });
    if (result.status !== 0) {
      throw new Error('Cannot inspect the completion watcher process');
    }
    return result.stdout.trimEnd().endsWith(` ${marker}`);
  } catch (error) {
    if (['ENOENT', 'ESRCH'].includes(error.code)) {
      return false;
    }
    throw error;
  }
}

// Serialize the lookup and PID publication across independent supervisors.
// The marker is sh -c's $0, never part of the script or docker logs argv.
export function ensureDockerWatcher(uuid, attempt, container, log, launch) {
  if (!uuid) {
    return Boolean(launch('sh'));
  }
  const dir = path.join(
    process.env.START_APP_FOLDER || DEFAULT_APP_FOLDER,
    'watchers'
  );
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, `${digest(uuid)}.pid`);
  const marker = `start-command-watcher-${digest(JSON.stringify([uuid, attempt, container, log || '']))}`;
  const lock = new LockManager(`${file}.lock`);
  if (!lock.acquire()) {
    throw new Error('Could not acquire the completion watcher lock');
  }
  try {
    if (matchesWatcher(file, marker)) {
      return 'running';
    }
    const pid = launch(marker);
    if (!pid) {
      return false;
    }
    atomicWrite(file, String(pid));
    return true;
  } finally {
    lock.release();
  }
}
