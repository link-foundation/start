#!/usr/bin/env bun
/**
 * Structural invariants for every GitHub Actions workflow (issue #158).
 *
 * These guard the CI/CD properties that silently regressed before: a job with
 * no timeout, a workflow-level `concurrency` block that cancels a started
 * release, a bare `always()` that keeps work running after cancellation, a
 * missing aggregate status job that lets a red run look green, and coverage
 * gates that swallow their own failures.
 *
 * The Rust suite mirrors these checks in `rust/tests/ci_workflow_invariants.rs`.
 */

import { describe, it } from 'bun:test';
import assert from 'node:assert';
import { readdirSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';

const workflowDir = resolve(
  import.meta.dirname,
  '..',
  '..',
  '.github',
  'workflows'
);
const repoRoot = resolve(import.meta.dirname, '..', '..');

// Jobs that push commits, tags, releases or packages. They must share one
// repository-wide concurrency group so two writers never run at once.
const WRITER_JOBS = new Set([
  'release',
  'instant-release',
  'changeset-pr',
  'auto-release',
  'manual-release',
]);
const MAIN_WRITER_GROUP = 'main-writer-${{ github.repository }}-main';

function listWorkflows() {
  return readdirSync(workflowDir)
    .filter((name) => /\.ya?ml$/.test(name))
    .sort();
}

function readWorkflow(name) {
  return readFileSync(join(workflowDir, name), 'utf8').replaceAll('\r\n', '\n');
}

/** Split a workflow into `{ name, body }` job blocks using indentation. */
function parseJobs(workflow) {
  const lines = workflow.split('\n');
  const jobsIndex = lines.findIndex((line) => line === 'jobs:');
  assert.notStrictEqual(jobsIndex, -1, 'workflow has no jobs: block');

  const jobs = [];
  for (let index = jobsIndex + 1; index < lines.length; index++) {
    const header = lines[index].match(/^ {2}([a-zA-Z0-9_-]+):\s*$/);
    if (!header) {
      continue;
    }
    const body = [];
    for (let cursor = index + 1; cursor < lines.length; cursor++) {
      const line = lines[cursor];
      if (/^ {2}[a-zA-Z0-9_-]+:\s*$/.test(line) || /^[a-zA-Z]/.test(line)) {
        break;
      }
      body.push(line);
    }
    jobs.push({ name: header[1], body: body.join('\n') });
  }
  return jobs;
}

/** Value of a key inside a job body, at any indentation depth. */
function jobKey(body, key, indent = 4) {
  const match = body.match(new RegExp(`^ {${indent}}${key}:[ \\t]*(.*)$`, 'm'));
  return match ? match[1].trim() : null;
}

/** Value of a key inside the job's `concurrency:` block. */
function concurrencyKey(body, key) {
  return jobKey(body, key, 6);
}

/** Split a job body into individual `- ...` step blocks. */
function parseSteps(body) {
  const lines = body.split('\n');
  const steps = [];
  let current = null;
  let indent = 0;
  for (const line of lines) {
    const start = line.match(/^(\s*)-\s/);
    if (start && (current === null || start[1].length === indent)) {
      if (current) {
        steps.push(current.join('\n'));
      }
      current = [line];
      indent = start[1].length;
      continue;
    }
    if (current) {
      current.push(line);
    }
  }
  if (current) {
    steps.push(current.join('\n'));
  }
  return steps;
}

/** True when line `index` of `workflow` sits inside a `run:` block. */
function inRunBlock(workflow, index) {
  const lines = workflow.split('\n');
  const line = lines[index];
  if (/^\s*(- )?run:/.test(line)) {
    return true;
  }
  const indent = line.length - line.trimStart().length;
  if (!line.trim()) {
    return false;
  }
  for (let cursor = index - 1; cursor >= 0; cursor--) {
    const previous = lines[cursor];
    if (!previous.trim()) {
      continue;
    }
    const previousIndent = previous.length - previous.trimStart().length;
    if (previousIndent >= indent) {
      continue;
    }
    return /^\s*(- )?run:\s*[|>]/.test(previous);
  }
  return false;
}

/** The `needs:` of a job, written inline (`[a, b]`) or as a block list. */
function parseNeeds(body) {
  const inline = jobKey(body, 'needs');
  if (inline === null) {
    return [];
  }
  if (inline) {
    return inline
      .split(/[,[\]]/)
      .map((entry) => entry.trim())
      .filter(Boolean);
  }
  const block = body.match(/^ {4}needs:\n((?: {6}- .*\n?)+)/m);
  return block
    ? block[1]
        .split('\n')
        .map((line) => line.replace(/^ {6}- /, '').trim())
        .filter(Boolean)
    : [];
}

/** Jobs the stage's pipeline-status gate passes to `--required`. */
function requiredStageJobs(jobs) {
  const status = jobs.find((job) => job.name === 'pipeline-status');
  const match = status && status.body.match(/--required ([\w,-]+)/);
  return match ? match[1].split(',') : [];
}

/** `workflow_dispatch` inputs as `{ name, body }` blocks. */
function dispatchInputs(workflow) {
  const section = workflow.match(
    /^ {2}workflow_dispatch:\n {4}inputs:\n((?: {6}.*\n| *\n)+)/m
  );
  if (!section) {
    return [];
  }
  return section[1]
    .split(/^(?= {6}[\w-]+:$)/m)
    .map((block) => {
      const header = block.match(/^ {6}([\w-]+):$/m);
      return header ? { name: header[1], body: block } : null;
    })
    .filter(Boolean);
}

const workflows = listWorkflows();

describe('CI workflow invariants', () => {
  it('finds every workflow file', () => {
    assert.ok(workflows.length >= 4, `only found ${workflows.join(', ')}`);
    for (const expected of [
      'js.yml',
      'rust.yml',
      'security.yml',
      'links.yml',
    ]) {
      assert.ok(workflows.includes(expected), `missing ${expected}`);
    }
  });

  it('declares a least-privilege default permission set', () => {
    for (const name of workflows) {
      const workflow = readWorkflow(name);
      assert.match(
        workflow,
        /^permissions:\n {2}contents: read$/m,
        `${name} must default to read-only contents permission`
      );
    }
  });

  it('gives every job a timeout', () => {
    for (const name of workflows) {
      for (const job of parseJobs(readWorkflow(name))) {
        if (jobKey(job.body, 'uses')) {
          // Reusable-workflow callers cannot declare a timeout; their jobs do.
          continue;
        }
        assert.ok(
          jobKey(job.body, 'timeout-minutes'),
          `${name}: job "${job.name}" has no timeout-minutes`
        );
      }
    }
  });

  it('never puts concurrency at workflow level', () => {
    for (const name of workflows) {
      assert.doesNotMatch(
        readWorkflow(name),
        /^concurrency:$/m,
        `${name}: workflow-level concurrency would also cancel started writers`
      );
    }
  });

  it('gives every job its own concurrency group', () => {
    for (const name of workflows) {
      for (const job of parseJobs(readWorkflow(name))) {
        if (job.name === 'pipeline-status') {
          continue;
        }
        const group = concurrencyKey(job.body, 'group');
        assert.ok(group, `${name}: job "${job.name}" has no concurrency group`);
      }
    }
  });

  it('protects main and the gated Rust stage from cancellation', () => {
    for (const name of workflows) {
      for (const job of parseJobs(readWorkflow(name))) {
        const group = concurrencyKey(job.body, 'group');
        if (!group) {
          continue;
        }
        const cancel = concurrencyKey(job.body, 'cancel-in-progress');
        if (WRITER_JOBS.has(job.name)) {
          assert.strictEqual(
            group,
            MAIN_WRITER_GROUP,
            `${name}: writer "${job.name}" must use the shared main-writer group`
          );
          assert.strictEqual(
            cancel,
            'false',
            `${name}: writer "${job.name}" must not be cancellable`
          );
        } else {
          assert.ok(
            job.name === 'recover'
              ? group === 'check-recovery-${{ github.event.workflow_run.id }}'
              : group.startsWith('check-') && group.includes('github.run_id'),
            `${name}: check "${job.name}" must use a check-* group, got ${group}`
          );
          assert.strictEqual(
            cancel,
            name === 'rust.yml' ||
              job.name === 'rust-stage' ||
              job.name === 'rust-main' ||
              job.name === 'recover'
              ? 'false'
              : "${{ github.event_name == 'pull_request' && github.event.action == 'synchronize' }}",
            `${name}: checks must preserve main and the gated Rust stage`
          );
        }
      }
    }
  });

  it('uses !cancelled() rather than always() outside the status job', () => {
    for (const name of workflows) {
      for (const job of parseJobs(readWorkflow(name))) {
        if (job.name === 'pipeline-status') {
          continue;
        }
        assert.doesNotMatch(
          job.body,
          /always\(\)/,
          `${name}: job "${job.name}" uses always(); use !cancelled() so cancellation propagates`
        );
      }
    }
  });

  it('aggregates every job into a pipeline-status gate', () => {
    for (const name of workflows) {
      const jobs = parseJobs(readWorkflow(name));
      const status = jobs.find((job) => job.name === 'pipeline-status');
      assert.ok(status, `${name}: no pipeline-status job`);
      assert.match(
        status.body,
        /if: always\(\)/,
        `${name}: pipeline-status must run even when jobs are cancelled`
      );
      for (const job of jobs) {
        if (
          job.name === 'pipeline-status' ||
          jobKey(job.body, 'uses')?.startsWith('./.github/workflows/rust.yml')
        ) {
          continue;
        }
        assert.match(
          status.body,
          new RegExp(`(^|[\\s\\[,])${job.name}([\\s\\],]|$)`, 'm'),
          `${name}: pipeline-status does not depend on "${job.name}"`
        );
      }
    }
  });

  it('configures git before checkout so no init hints are printed', () => {
    for (const name of workflows) {
      const workflow = readWorkflow(name);
      assert.match(workflow, /GIT_CONFIG_COUNT: '1'/, `${name}`);
      assert.match(
        workflow,
        /GIT_CONFIG_KEY_0: init\.defaultBranch/,
        `${name}`
      );
      assert.match(workflow, /GIT_CONFIG_VALUE_0: main/, `${name}`);
    }
  });

  it('never swallows a failing command in a quality gate', () => {
    for (const name of workflows) {
      const workflow = readWorkflow(name);
      for (const [index, line] of workflow.split('\n').entries()) {
        // `|| true` on a `grep` that is allowed to find nothing is fine; the
        // regression was `... | tee coverage.txt || true`, which hid failing
        // tests from the coverage job.
        const hidesAGate = /\btee\b|\bbun run\b|\bcargo\b|\bnpm run\b/.test(
          line
        );
        if (
          line.includes('|| true') &&
          hidesAGate &&
          !line.trimStart().startsWith('#')
        ) {
          assert.fail(
            `${name}:${index + 1} uses "|| true", which hides failures: ${line.trim()}`
          );
        }
      }
    }
  });

  it('references only helper scripts that exist', () => {
    const pattern = /(?:bash|node|bun)\s+(scripts\/[A-Za-z0-9._/-]+)/g;
    for (const name of workflows) {
      const workflow = readWorkflow(name);
      for (const match of workflow.matchAll(pattern)) {
        const scriptPath = join(repoRoot, match[1]);
        assert.doesNotThrow(
          () => readFileSync(scriptPath),
          `${name} references missing ${match[1]}`
        );
      }
    }
  });

  // --- issue #168: false negatives the pipeline could not see -------------

  it('lints and audits the workflows themselves', () => {
    assert.ok(
      workflows.includes('workflows.yml'),
      'no workflows.yml: nothing ran actionlint or zizmor over .github/workflows'
    );
    const meta = readWorkflow('workflows.yml');
    assert.match(
      meta,
      /rhysd\/actionlint/,
      'workflows.yml must run actionlint'
    );
    assert.match(meta, /zizmor/, 'workflows.yml must run zizmor');
    for (const config of ['zizmor.yml', 'actionlint.yaml']) {
      assert.doesNotThrow(
        () => readFileSync(join(repoRoot, '.github', config)),
        `missing .github/${config}`
      );
    }
  });

  it('never interpolates untrusted context into a run: block', () => {
    // actionlint/zizmor call this template-injection: the value is attacker
    // controlled on a fork PR and is pasted into the shell verbatim.
    const untrusted =
      /\$\{\{\s*github\.(head_ref|base_ref|event\.[A-Za-z0-9_.]*(title|body|name|label|ref))/;
    for (const name of workflows) {
      for (const [index, line] of readWorkflow(name).split('\n').entries()) {
        if (line.trimStart().startsWith('#')) {
          continue;
        }
        if (inRunBlock(readWorkflow(name), index) && untrusted.test(line)) {
          assert.fail(
            `${name}:${index + 1} interpolates untrusted context into run:; pass it through env: instead - ${line.trim()}`
          );
        }
      }
    }
  });

  it('does not persist credentials on read-only checkouts', () => {
    for (const name of workflows) {
      for (const job of parseJobs(readWorkflow(name))) {
        if (WRITER_JOBS.has(job.name)) {
          continue;
        }
        for (const step of parseSteps(job.body)) {
          if (!/uses:\s*actions\/checkout/.test(step)) {
            continue;
          }
          assert.match(
            step,
            /persist-credentials:\s*false/,
            `${name}: read-only job "${job.name}" checks out with the token left in .git/config`
          );
        }
      }
    }
  });

  it('pins third-party actions to a commit hash', () => {
    // Trusted first-party namespaces may use a moving tag; anything else is a
    // mutable ref in a job that can hold write credentials.
    const trusted =
      /^(actions|github|docker|astral-sh|lycheeverse|zizmorcore|changesets)\//;
    for (const name of workflows) {
      const workflow = readWorkflow(name);
      for (const match of workflow.matchAll(/uses:\s*(\S+)/g)) {
        const reference = match[1];
        if (reference.startsWith('docker://') || reference.startsWith('./')) {
          continue;
        }
        if (trusted.test(reference)) {
          continue;
        }
        assert.match(
          reference,
          /@[0-9a-f]{40}$/,
          `${name}: third-party action ${reference} must be pinned to a commit hash`
        );
      }
    }
  });

  it('audits both dependency graphs for advisories', () => {
    const security = readWorkflow('security.yml');
    const rust = readWorkflow('rust.yml');
    assert.ok(parseJobs(security).some((job) => job.name === 'npm-audit'));
    assert.ok(parseJobs(rust).some((job) => job.name === 'cargo-audit'));
    assert.match(rust, /cargo audit --file Cargo.lock --deny warnings/);
    assert.match(
      security,
      /npm audit --package-lock-only --ignore-scripts --audit-level=high/
    );
    assert.match(
      security,
      /bun audit/,
      'JavaScript must audit the Bun lockfile'
    );
  });

  it('lints the repository-level scripts/ directory', () => {
    // js/eslint.config.mjs has js/ as its base path, so `eslint .` run from js/
    // silently skipped scripts/ - the release automation (issue #168).
    assert.doesNotThrow(
      () => readFileSync(join(repoRoot, 'eslint.config.mjs')),
      'no repository-level eslint.config.mjs: scripts/ would go unlinted'
    );
    const js = readWorkflow('js.yml');
    assert.match(js, /lint:scripts/, 'js.yml must lint scripts/');
    assert.match(
      js,
      /format:check:scripts/,
      'js.yml must format-check scripts/'
    );
  });

  it('scopes CodeQL to this project\u2019s own code', () => {
    // Without this, CodeQL extracts the third-party bundles archived under
    // dev/log/ as evidence and fails pull requests on other projects'
    // findings (issue #168: js/redos in the vendored use-m snapshot).
    const security = readWorkflow('security.yml');
    const codeqlJob = parseJobs(security).find((job) => job.name === 'codeql');
    assert.ok(codeqlJob, 'security.yml has no codeql job');
    const configPath = jobKey(codeqlJob.body, 'config-file', 10);
    assert.ok(
      configPath,
      'the CodeQL init step must pass config-file, or archived evidence is analysed'
    );
    const config = readFileSync(join(repoRoot, configPath), 'utf8');
    assert.match(
      config,
      /^paths-ignore:/m,
      `${configPath} has no paths-ignore`
    );
    assert.match(
      config,
      /^\s*-\s*dev\/log\s*$/m,
      `${configPath} must exclude dev/log`
    );
  });

  it('uses the same CodeQL analysis categories on pull requests and main', () => {
    const security = readWorkflow('security.yml');
    const codeql = parseJobs(security).find((job) => job.name === 'codeql');
    assert.ok(codeql, 'security.yml has no codeql job');
    assert.equal(
      jobKey(codeql.body, 'category', 10),
      '.github/workflows/security.yml:codeql/language:${{ matrix.language }}'
    );
  });

  it('fails a pull request whose Cargo.lock is out of date', () => {
    // A release bump that rewrote only Cargo.toml left Cargo.lock behind and
    // every later cargo run silently rewrote it (issue #234).
    const lint = parseJobs(readWorkflow('rust.yml')).find(
      (job) => job.name === 'lint'
    );
    assert.ok(lint, 'rust.yml has no lint job');
    assert.match(lint.body, /cargo metadata --locked/);
  });

  it('gates pull requests on every dependency being its latest release', () => {
    // Obsolete dependencies, sensitive-data-sanitizer among them, stayed in
    // use unnoticed (issue #253).
    const jsJobs = parseJobs(readWorkflow('js.yml'));
    const freshness = jsJobs.find((job) => job.name === 'dependency-freshness');
    assert.ok(freshness, 'js.yml has no dependency-freshness job');
    assert.match(
      freshness.body,
      /scripts\/check-dependency-freshness\.mjs --lockfiles\n/
    );
    const status = jsJobs.find((job) => job.name === 'pipeline-status');
    assert.ok(parseNeeds(status.body).includes('dependency-freshness'));
    const lint = parseJobs(readWorkflow('rust.yml')).find(
      (job) => job.name === 'lint'
    );
    assert.match(lint.body, /cargo update --dry-run --color never/);
  });

  it('reports a failed Rust test as a failed test, not low coverage', () => {
    // Without pipefail a failing test reached the threshold check as an empty
    // value: "Coverage % is below the 50% threshold" (issue #234).
    const coverage = parseJobs(readWorkflow('rust.yml')).find(
      (job) => job.name === 'coverage'
    );
    assert.ok(coverage, 'rust.yml has no coverage job');
    assert.match(coverage.body, /set -o pipefail/);
    assert.match(coverage.body, /cargo tarpaulin --engine llvm/);
    assert.match(coverage.body, /--objects "\$PWD\/target\/debug\/start"/);
    assert.match(
      coverage.body,
      /scripts\/check-rust-coverage\.mjs coverage\/tarpaulin\.log --threshold 80\b/
    );
    assert.doesNotMatch(
      coverage.body,
      /grep -oP/,
      'parse tarpaulin output through the tested helper'
    );
    assert.ok(
      coverage.body.includes(
        'cargo-tarpaulin-bin-${{ env.TARPAULIN_VERSION }}'
      ),
      'an unversioned tarpaulin cache key never picks up a new release'
    );
  });

  it('parses coverage through the tested helper, not an inline grep', () => {
    const js = readWorkflow('js.yml');
    assert.doesNotMatch(
      js,
      /grep -oP '\\d\+\\\.\\d\+\(\?=%\)'/,
      'the inline coverage grep never matched Bun output (issue #158)'
    );
    assert.match(js, /scripts\/measure-js-coverage\.mjs coverage\/lcov\.info/);
    assert.match(
      js,
      /scripts\/check-js-coverage\.mjs coverage\/lcov\.info --threshold 80/
    );
    assert.doesNotMatch(
      js,
      /Could not determine coverage, skipping check/,
      'an unparsable coverage report must fail, not skip'
    );
  });
  it('releases only after every check its stage requires has passed', () => {
    // Rust Auto Release needed only [lint, test, build] and started in run
    // 39257928573 while the tarpaulin test run was failing (issue #234).
    for (const name of ['js.yml', 'rust.yml']) {
      const jobs = parseJobs(readWorkflow(name));
      const required = requiredStageJobs(jobs);
      assert.ok(required.length > 0, `${name}: no --required list`);
      const releases = jobs.filter(
        (job) => WRITER_JOBS.has(job.name) && job.name !== 'changeset-pr'
      );
      assert.ok(releases.length > 0, `${name}: no release jobs`);
      for (const job of releases) {
        const needs = parseNeeds(job.body);
        for (const check of required) {
          assert.ok(
            needs.includes(check),
            `${name}: ${job.name} does not wait for ${check}`
          );
        }
        // The job-level `needs.*` also sees skipped ancestors (changeset-check
        // and changelog are skipped on push), so a wildcard check skipped
        // every main release; only named results are reliable (issue #240).
        assert.ok(
          !job.body.includes('needs.*'),
          `${name}: ${job.name} checks needs.* instead of named results`
        );
        for (const check of needs) {
          assert.ok(
            job.body.includes(`needs.${check}.result == 'success'`),
            `${name}: ${job.name} may start without a successful ${check}`
          );
        }
      }
    }
  });

  it('fails a main run whose release was skipped although its needs succeeded', () => {
    // Nothing was published for days while every run looked green (#240).
    for (const [name, release] of [
      ['js.yml', 'release'],
      ['rust.yml', 'auto-release'],
    ]) {
      const jobs = parseJobs(readWorkflow(name));
      const job = jobs.find((entry) => entry.name === release);
      const gate = jobs.find((entry) => entry.name === 'pipeline-status');
      assert.ok(
        gate.body.includes(
          `--release '${release}:${parseNeeds(job.body).join(',')}'`
        ),
        `${name}: pipeline-status does not check that ${release} ran`
      );
    }
  });

  it('gives every required dispatch input a default', () => {
    // `gh workflow run` cannot fill a form; a required input without a
    // default makes the dispatch API answer HTTP 422 (issue #234).
    for (const name of workflows) {
      for (const input of dispatchInputs(readWorkflow(name))) {
        if (/^ {8}required: true$/m.test(input.body)) {
          assert.match(
            input.body,
            /^ {8}default: /m,
            `${name}: dispatch input "${input.name}" has no default`
          );
        }
      }
    }
  });
  it('opens release pull requests with a token that triggers their checks', () => {
    // A pull request opened with the built-in GITHUB_TOKEN starts no
    // pull_request workflows, so the changeset PR never ran its checks
    // (issue #234; template issue #192).
    for (const name of workflows) {
      for (const { name: key, body } of parseJobs(readWorkflow(name))) {
        if (!body.includes('peter-evans/create-pull-request@')) {
          continue;
        }
        assert.ok(
          !/^ {10}token: \$\{\{ secrets\.GITHUB_TOKEN \}\}/m.test(body),
          `${name}: ${key} opens its pull request with GITHUB_TOKEN`
        );
        assert.ok(
          /^ {10}token: \$\{\{ secrets\.RELEASE_PR_TOKEN \}\}/m.test(body) &&
            body.includes('::error::RELEASE_PR_TOKEN is required'),
          `${name}: ${key} must use RELEASE_PR_TOKEN and fail loudly without it`
        );
      }
    }
  });

  it('re-runs a path-filtered workflow when a script it runs changes', () => {
    // workflows.yml ran only on `.github/**`, so a broken
    // scripts/install-actionlint.sh merged without the linter running.
    for (const name of workflows) {
      const workflow = readWorkflow(name);
      const filters = [
        ...workflow.matchAll(/^ {4}paths:\n((?: {6}- .*\n)+)/gm),
      ].map((match) =>
        match[1]
          .split('\n')
          .map((line) =>
            line
              .replace(/^ {6}- /, '')
              .replace(/'/g, '')
              .trim()
          )
          .filter(Boolean)
      );
      if (filters.length === 0) {
        continue;
      }
      const scripts = new Set(
        [...workflow.matchAll(/\bscripts\/[\w.-]+\.(?:sh|mjs|js)\b/g)].map(
          (match) => match[0]
        )
      );
      for (const paths of filters) {
        for (const script of scripts) {
          assert.ok(
            paths.includes(script) || paths.includes('scripts/**'),
            `${name}: ${script} changes do not trigger the workflow`
          );
        }
      }
    }
  });
});
