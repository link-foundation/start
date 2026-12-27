// Pass the directory of the pinned oven-sh/setup-bun checkout. Run its built
// JS with an isolated home, a fake local Bun binary and no external requests.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

const home = mkdtempSync(join(tmpdir(), 'setup-bun-'));
try {
  const bin = join(home, '.bun/bin');
  mkdirSync(bin, { recursive: true });
  writeFileSync(join(bin, 'bun'), '#!/bin/sh\necho 1.5.0\n', { mode: 0o755 });
  for (const version of ['1.x', '', '1.5.0']) {
    const result = spawnSync(process.execPath, ['-e', `
      global.fetch = async url => {
        console.log("request", url);
        throw new TypeError("fetch failed");
      };
      require(process.argv[1]);
    `, resolve(process.argv[2], 'dist/setup/index.js')], {
      cwd: home, encoding: 'utf8', env: {
        PATH: process.env.PATH, HOME: home, RUNNER_TEMP: home,
        'INPUT_BUN-VERSION': version, 'INPUT_NO-CACHE': 'false',
      },
    });
    console.log(version || 'default', result.status, result.stdout, result.stderr);
    assert.equal(result.status, version === '1.5.0' ? 0 : 1);
    if (result.status) {
      assert.match(result.stdout, /refs\/tags/);
      assert.match(result.stdout, /TypeError: fetch failed/);
    } else {
      assert.doesNotMatch(result.stdout, /request /);
      assert.match(result.stdout, /Using existing Bun installation: 1.5.0/);
    }
  }
} finally {
  rmSync(home, { recursive: true, force: true });
}
