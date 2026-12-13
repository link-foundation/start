#!/usr/bin/env bun
import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { TextDecoder } from 'node:util';
import { gunzipSync } from 'node:zlib';

const root = new URL('../..', import.meta.url);
const evidence = fileURLToPath(
  new URL('dev/log/issues/289/pulls/290/evidence.tar', root)
);
const readEvidence = (file) =>
  gunzipSync(
    execFileSync('tar', ['-xOf', evidence, '--', file], {
      maxBuffer: 16 * 1024 * 1024,
    })
  ).toString();
const read = (file) => JSON.parse(readEvidence(file));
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
const [ciLog = 'corrected-ci-49094274748.log.gz', logFile] =
  process.argv.slice(2);
if (ciLog === '--log-file' && !logFile) {
  throw new Error('--log-file requires the path to a downloaded workflow log');
}
const observedTests = new Map();
const namedIssueResults = new Map();

function observe(path, job, step, outcome, line, name) {
  if (!observedTests.has(path)) {
    observedTests.set(path, new Map());
  }
  const jobs = observedTests.get(path);
  const key = `${job}\t${step}`;
  if (!jobs.has(key)) {
    jobs.set(key, {
      job,
      step,
      firstResultLine: line,
      passed: 0,
      skipped: 0,
      failed: 0,
    });
  }
  jobs.get(key)[outcome] += 1;

  const issues = new Set(
    [...name.matchAll(/#(\d+)\b/g)].map((match) => Number(match[1]))
  );
  const regressionIssue = path.match(/\/regression[-_](\d+)\.[a-z]+$/)?.[1];
  if (regressionIssue) {
    issues.add(Number(regressionIssue));
  }
  for (const issue of issues) {
    if (!namedIssueResults.has(issue)) {
      namedIssueResults.set(issue, []);
    }
    namedIssueResults.get(issue).push({ path, name, job, step, outcome, line });
  }
}

function indexResults() {
  const filesByJob = new Map();
  const rustRuns = new Map();
  const log =
    ciLog === '--log-file'
      ? readFileSync(logFile, 'utf8')
      : readEvidence(ciLog);
  const lines = log.split('\n');
  for (const [index, line] of lines.entries()) {
    const header = line.match(/^([^\t]+)\t([^\t]+)\t\S+ (.*)$/);
    if (!header) {
      continue;
    }
    const [, job, step, output] = header;
    if (job.startsWith('Test (Bun on ')) {
      const file = output.match(/^##\[group\](test[/\\].+\.[cm]?js):$/)?.[1];
      if (file) {
        filesByJob.set(job, `js/${file.replaceAll('\\', '/')}`);
      } else if (output === '##[endgroup]') {
        filesByJob.delete(job);
      }
      const test = output.match(
        /^\((pass|skip|fail)\) (.+?)(?: \[[\d.]+\w+\])?$/
      );
      if (test && filesByJob.has(job)) {
        observe(
          filesByJob.get(job),
          job,
          step,
          { pass: 'passed', skip: 'skipped', fail: 'failed' }[test[1]],
          index + 1,
          test[2]
        );
      }
    } else if (job.startsWith('Rust CI/CD / Test (')) {
      if (!rustRuns.has(job)) {
        rustRuns.set(job, { executables: [], batches: [] });
      }
      const { executables, batches } = rustRuns.get(job);
      const executable = output.match(
        /Running[^`]*`[^` ]*[/\\]([\w-]+)-[0-9a-f]{16}(?:\.exe)?`$/
      )?.[1];
      if (executable || /\bDoc-tests\b/.test(output)) {
        executables.push(executable ?? null);
      }
      const running = output.match(/^running (\d+) tests?$/);
      if (running) {
        batches.push({ expected: Number(running[1]), tests: [] });
      }
      const batch = batches.at(-1);
      const test = output.match(/^test ([^ ]+) \.\.\. (ok|ignored|FAILED)\b/);
      if (batch && test) {
        batch.tests.push({ name: test[1], outcome: test[2], step, index });
      }
    }
  }

  for (const [job, { executables, batches }] of rustRuns) {
    // Cargo's executable headers arrive on stderr. Pair their order with the
    // test harness's stdout batches even when the streams arrive interleaved.
    if (executables.length !== batches.length) {
      throw new Error(`Incomplete Rust test batches in ${job}`);
    }
    for (const [index, executable] of executables.entries()) {
      if (!executable) continue; // Doctest names include paths and line numbers.
      const { expected, tests } = batches[index];
      if (tests.length !== expected) {
        throw new Error(
          `Incomplete Rust test batch for ${executable} in ${job}`
        );
      }
      for (const test of tests) {
        let path = `rust/tests/${executable}.rs`;
        if (executable === 'start_command') {
          const [module] = test.name.split('::');
          path =
            currentPath(`rust/src/${module}.rs`) ?? `rust/src/${module}/mod.rs`;
        }
        if (existsSync(new URL(path, root))) {
          observe(
            path,
            job,
            test.step,
            { ok: 'passed', ignored: 'skipped', FAILED: 'failed' }[
              test.outcome
            ],
            test.index + 1,
            test.name
          );
        }
      }
    }
  }
}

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

indexResults();
if (observedTests.size === 0) {
  throw new Error(`No JavaScript or Rust test results found in ${ciLog}`);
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
      `(issue[[:space:]]+|\\()#${issue.number}([^0-9]|$)|regression[-_]${issue.number}([^0-9]|$)`,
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
  const testPaths = new Set([
    ...referencedTests,
    ...pullNumbers.flatMap((number) => history.get(number).currentTests),
  ]);
  const testRuns = [...testPaths].flatMap((path) =>
    observedTests.has(path)
      ? [{ path, jobs: [...observedTests.get(path).values()] }]
      : []
  );
  console.log(
    JSON.stringify({
      number: issue.number,
      type: issue.pull_request ? 'pull request' : 'issue',
      title: issue.title,
      url: issue.html_url,
      closedAt: issue.closed_at,
      stateReason: issue.state_reason,
      ...(requiredReferences.length && {
        requiredClosingIssues: [
          ...new Set([issue.number, ...requiredReferences]),
        ],
      }),
      deliveries: pullNumbers.map((number) => ({
        number,
        ...history.get(number),
      })),
      referencedTests,
      testRuns,
      ...(namedIssueResults.has(issue.number) && {
        namedIssueResults: namedIssueResults.get(issue.number),
      }),
    })
  );
}
