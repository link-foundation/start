// Main runs both suites through js.yml. A successful PR, a partial stage or
// a later push must never narrow the range checked by either parity job.
import { spawnSync } from 'node:child_process';

function ancestor(base, head, cwd) {
  return (
    spawnSync('git', ['merge-base', '--is-ancestor', base, head], {
      cwd,
      stdio: 'ignore',
    }).status === 0
  );
}

export async function pushComparisonBase(
  before,
  head,
  {
    repository = process.env.GITHUB_REPOSITORY,
    token = process.env.ACTIONS_READ_TOKEN,
    cwd = process.cwd(),
    request = globalThis.fetch,
  } = {}
) {
  if (!token || !repository || !ancestor(before, head, cwd)) {
    return before;
  }
  const url = new URL(
    `https://api.github.com/repos/${repository}/actions/workflows/js.yml/runs?event=push&branch=main&per_page=100`
  );
  const seen = new Set();
  try {
    // Filtered workflow queries return at most 1,000 runs, newest first.
    for (let page = 1; page <= 10; page++) {
      url.searchParams.set('page', page);
      const response = await request(url, {
        headers: { Authorization: `Bearer ${token}` },
        signal: AbortSignal.timeout(10000),
      });
      if (!response.ok) {
        throw new Error(`Actions returned HTTP ${response.status}`);
      }
      const { workflow_runs: runs } = await response.json();
      for (const run of runs) {
        const sha = run.head_sha;
        if (
          run.event !== 'push' ||
          run.head_branch !== 'main' ||
          !/^[a-f0-9]{40}$/.test(sha) ||
          seen.has(sha)
        ) {
          continue;
        }
        seen.add(sha);
        if (
          run.status === 'completed' &&
          run.conclusion === 'success' &&
          sha !== head &&
          ancestor(sha, before, cwd)
        ) {
          return sha;
        }
      }
      if (runs.length < 100) {
        break;
      }
    }
  } catch (error) {
    console.log(`Unable to verify earlier pushes: ${error.message}`);
  }
  console.log(
    'No successful ancestor verified. Checking the complete push range.'
  );
  return before;
}
