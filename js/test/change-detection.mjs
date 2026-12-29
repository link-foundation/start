import { pushComparisonBase } from '../../scripts/push-comparison.mjs';
import { it } from 'bun:test';
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { resolve } from 'node:path';

it('compares the PR from its merge base and a push across all commits', async () => {
  const cwd = mkdtempSync(resolve(tmpdir(), 'start-diff-'));
  const git = (...args) =>
    execFileSync('git', args, { cwd, encoding: 'utf8' }).trim();
  const commit = (file) => {
    writeFileSync(resolve(cwd, file), file);
    git('add', file);
    git(
      '-c',
      'user.email=test@example.com',
      '-c',
      'user.name=Test',
      'commit',
      '-qm',
      file
    );
    return git('rev-parse', 'HEAD');
  };
  const run = (event, base, head, script = 'detect-code-changes') =>
    spawnSync(
      process.execPath,
      [resolve(import.meta.dirname, '../../scripts', `${script}.mjs`)],
      {
        cwd,
        encoding: 'utf8',
        env: {
          ...process.env,
          ACTIONS_READ_TOKEN: '',
          GITHUB_OUTPUT: '',
          GITHUB_EVENT_NAME: event,
          GITHUB_BASE_SHA: base,
          GITHUB_HEAD_SHA: head,
        },
      }
    );
  try {
    git('init', '-q', '-b', 'main');
    const start = commit('README.md');
    mkdirSync(resolve(cwd, 'js'));
    const base = commit('js/base.js');
    git('checkout', '-qb', 'topic', start);
    mkdirSync(resolve(cwd, 'rust'));
    const broken = commit('rust/example.rs');
    const head = commit('notes.md');
    const pr = run('pull_request', base, head);
    assert.equal(pr.status, 0, pr.stderr);
    assert.match(pr.stdout, /any-js-code-changed=false/);
    assert.match(pr.stdout, /any-rust-code-changed=true/);
    assert.match(run('push', start, head).stdout, /any-rust-code-changed=true/);
    assert.match(pr.stdout, new RegExp(`compare-base=${base}`));

    // A docs push after a failed Rust-only change must recheck that change.
    const green = (sha) => ({
      head_sha: sha,
      event: 'push',
      head_branch: 'main',
      status: 'completed',
      conclusion: 'success',
    });
    const select = (runs) =>
      pushComparisonBase(broken, head, {
        cwd,
        repository: 'example/start',
        token: 'test',
        request: async (url) => {
          assert.equal(
            url.pathname,
            '/repos/example/start/actions/workflows/js.yml/runs'
          );
          return Response.json({ workflow_runs: runs });
        },
      });
    const previous = await select([
      green(head),
      green(base), // A different branch, outside the push ancestry.
      { ...green(broken), event: 'pull_request' },
      { ...green(broken), head_branch: 'topic' },
      { ...green(broken), conclusion: 'failure' },
      green(broken), // Superseded by the failed run.
      green(start),
    ]);
    assert.equal(previous, start);
    assert.match(
      run('push', broken, head).stdout,
      /any-rust-code-changed=false/
    );
    assert.match(
      run('push', previous, head).stdout,
      /any-rust-code-changed=true/
    );
    assert.equal(await select([green(broken), green(start)]), broken);
    assert.equal(await select([]), broken);
    const missing = '1'.repeat(40);
    assert.notEqual(run('pull_request', base, missing).status, 0);
    mkdirSync(resolve(cwd, 'js/.changeset'), { recursive: true });
    writeFileSync(
      resolve(cwd, 'js/.changeset/old.md'),
      "---\n'start-command': patch\n---\nUnrelated fragment."
    );
    assert.notEqual(
      run('pull_request', base, missing, 'validate-changeset').status,
      0
    );
  } finally {
    rmSync(cwd, { recursive: true, force: true });
  }
});
