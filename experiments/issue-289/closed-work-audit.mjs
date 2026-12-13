#!/usr/bin/env bun
import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { gunzipSync } from 'node:zlib';

const root = new URL('../..', import.meta.url);
const evidence = new URL('dev/log/issues/289/pulls/290/', root);
const read = (file) =>
  JSON.parse(gunzipSync(readFileSync(new URL(file, evidence))).toString());
const git = (...args) =>
  execFileSync('git', args, { cwd: root, encoding: 'utf8' }).trim();
const items = read('closed-work.json.gz').sort((a, b) => a.number - b.number);
const pulls = read('closing-pulls.json.gz').flatMap(
  (page) => page.data.repository.pullRequests.nodes
);
const merged = new Map(pulls.map((pull) => [pull.number, pull]));
const deliveries = new Map();
const history = new Map();
const testPath = /^(js\/test\/|rust\/tests\/|parity\/fixtures\/)/;
const artifactPath =
  /^(\.github\/|docs\/|examples\/|experiments\/|lib\/)|\.md$/i;
const testCache = new Map();

function includesTests(path) {
  if (!testCache.has(path)) {
    testCache.set(
      path,
      testPath.test(path) ||
        (/^rust\/src\/.*\.rs$/.test(path) &&
          /^\s*#\[test\]/m.test(readFileSync(new URL(path, root), 'utf8')))
    );
  }
  return testCache.get(path);
}

function currentPath(path) {
  if (existsSync(new URL(path, root))) {
    return path;
  }
  const renamed = path
    .replace(/^(js\/test\/.*)\.test\.js$/, '$1.js')
    .replace(/^(rust\/tests\/.*)_test\.rs$/, '$1.rs');
  return renamed !== path && existsSync(new URL(renamed, root))
    ? renamed
    : null;
}

for (const pull of pulls) {
  const sha = pull.mergeCommit.oid;
  const paths = git('diff', '--name-only', `${sha}^1`, sha)
    .split('\n')
    .filter(Boolean);
  const survivingPaths = [...new Set(paths.map(currentPath).filter(Boolean))];
  const closingIssues = pull.closingIssuesReferences.nodes.filter((issue) =>
    issue.url.startsWith('https://github.com/link-foundation/start/issues/')
  );
  history.set(pull.number, {
    sha,
    closingIssues: closingIssues.map((issue) => issue.number),
    changedPaths: paths,
    currentTests: survivingPaths.filter(includesTests),
    currentArtifacts: survivingPaths.filter((path) => artifactPath.test(path)),
  });
  for (const issue of closingIssues) {
    const numbers = deliveries.get(issue.number) || [];
    numbers.push(pull.number);
    deliveries.set(issue.number, numbers);
  }
}

for (const issue of items) {
  // A test that names the issue can survive renames and subsequent refactors.
  const mentions = Bun.spawnSync({
    cwd: root.pathname,
    cmd: [
      'git',
      'grep',
      '-l',
      '-E',
      `#${issue.number}([^0-9]|$)`,
      '--',
      'js/test',
      'rust/tests',
      'rust/src',
    ],
  });
  if (mentions.exitCode > 1) {
    throw new Error(new TextDecoder().decode(mentions.stderr));
  }
  const referencedTests = new TextDecoder()
    .decode(mentions.stdout)
    .trim()
    .split('\n')
    .filter(Boolean);
  const pullNumbers = issue.pull_request
    ? merged.has(issue.number)
      ? [issue.number]
      : []
    : deliveries.get(issue.number) || [];
  const body = issue.body || '';
  const requiredReferences =
    !issue.pull_request && /closing references/i.test(body)
      ? [...body.matchAll(/^Fixes #(\d+)[ \r]*$/gm)].map((match) =>
          Number(match[1])
        )
      : [];
  console.log(
    JSON.stringify({
      number: issue.number,
      type: issue.pull_request ? 'pull request' : 'issue',
      title: issue.title,
      url: issue.html_url,
      closedAt: issue.closed_at,
      stateReason: issue.state_reason,
      ...(requiredReferences.length && {
        requiredClosingIssues: [...new Set([issue.number, ...requiredReferences])],
      }),
      deliveries: pullNumbers.map((number) => ({
        number,
        ...history.get(number),
      })),
      referencedTests,
    })
  );
}
