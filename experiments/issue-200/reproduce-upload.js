// Exercise the verified upload with a local GitHub CLI fixture.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'issue-200-'));
try {
  const log = path.join(dir, 'execution.log');
  const token = 'gh' + 'p_' + 'a'.repeat(36);
  fs.writeFileSync(log, `GITHUB_TOKEN=${token}\n`);
  const capture = path.join(dir, 'parts');
  fs.mkdirSync(capture);
  const fixture = path.resolve(import.meta.dir, '../../js/test/fixtures/fake-upload-gh.mjs');
  fs.writeFileSync(
    path.join(dir, 'gh'),
    `#!/bin/sh\nexec "$UPLOAD_TEST_BUN" "$UPLOAD_TEST_GH" "$@"\n`,
    { mode: 0o755 }
  );
  const moduleUrl = new URL('../../js/src/lib/log-uploader.js', import.meta.url);
  const output = execFileSync(
    process.execPath,
    [
      '-e',
      `import { uploadLogPath } from ${JSON.stringify(moduleUrl.href)}; const result = await uploadLogPath(process.env.SOURCE_LOG); if (!result.success) throw new Error(result.error);`,
    ],
    {
      env: {
        ...process.env,
        PATH: `${dir}${path.delimiter}${process.env.PATH}`,
        SOURCE_LOG: log,
        GH_CONFIG_DIR: dir,
        GH_UPLOAD_REPOSITORY: 'octocat/private-logs',
        GH_UPLOAD_BRANCH: 'main',
        GH_UPLOAD_DRY_MODE: 'false',
        UPLOAD_CAPTURE: capture,
        UPLOAD_TEST_BUN: process.execPath,
        UPLOAD_TEST_GH: fixture,
      },
      encoding: 'utf8',
      stdio: 'pipe',
    }
  );
  assert.match(output, /Uploaded log: https:\/\/github\.com\/octocat\/private-logs\//);
  const parts = fs.readdirSync(capture).filter((name) => name.endsWith('.log')).sort();
  const uploaded = parts.map((name) => fs.readFileSync(path.join(capture, name), 'utf8')).join('');
  assert.equal(uploaded, 'GITHUB_TOKEN=[REDACTED]\n');
  assert.equal(fs.readFileSync(log, 'utf8'), `GITHUB_TOKEN=${token}\n`);
  console.log(`Verified ${parts.length} redacted part(s) and the original local log`);
} finally {
  fs.rmSync(dir, { recursive: true, force: true });
}
