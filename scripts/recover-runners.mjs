#!/usr/bin/env bun
// Adapted from the three pipeline templates' unacquired-job workflows.
// Only read Actions and Checks metadata. Never run code from the triggering run.
import { sleepSync } from 'bun';
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { debug } from './debug-print.mjs';

const missingRunner =
  /^The job was not acquired by Runner of type hosted even after multiple attempts\.?$/i;
const gates = new Set([
  'JavaScript Stage',
  'Rust CI/CD / Rust Stage',
  'Rust CI/CD (main) / Rust Stage',
  'Pipeline Status',
  'Security / Pipeline Status',
]);

export function api(
  path,
  method = 'GET',
  execute = execFileSync,
  wait = sleepSync
) {
  const pages = path.endsWith('/jobs') || path.endsWith('/annotations');
  const args = ['api', '--method', method];
  if (pages) {
    args.push('--paginate', '--slurp');
  }
  args.push(`repos/${process.env.GITHUB_REPOSITORY}/${path}`);
  // Never repeat an ambiguous write. The CLI handles pagination for reads.
  for (let attempt = 1; ; attempt++) {
    try {
      const body = execute('gh', args, { encoding: 'utf8' });
      if (method !== 'GET') {
        return;
      }
      return JSON.parse(body);
    } catch (error) {
      const message = String(error.stderr || error.message);
      if (
        method !== 'GET' ||
        attempt >= 3 ||
        !/HTTP (?:429|5\d\d)\b|unexpected (?:end of JSON input|EOF)|ECONNRESET|ETIMEDOUT|TLS handshake timeout/i.test(
          message
        )
      ) {
        throw error;
      }
      debug('Retrying a transient GitHub read', attempt);
      wait(500 * 2 ** (attempt - 1));
    }
  }
}

function attemptJobs(request, endpoint, attempt) {
  const pages = request(`${endpoint}/attempts/${attempt}/jobs`);
  const jobs = pages.flatMap((page) => page.jobs);
  if (
    !jobs.length ||
    pages.some(
      (page) => !Array.isArray(page.jobs) || page.total_count !== jobs.length
    ) ||
    new Set(jobs.map((job) => job.id)).size !== jobs.length
  ) {
    throw new Error('Incomplete Actions job list');
  }
  return jobs;
}

function diagnostics(request, job) {
  const id = job.check_run_url?.match(/\/check-runs\/(\d+)$/)?.[1];
  if (!id) {
    return [];
  }
  const pages = request(`check-runs/${id}/annotations`);
  if (!pages.length || !pages.every(Array.isArray)) {
    throw new Error('Incomplete check annotations');
  }
  return pages
    .flat()
    .filter((item) => item.annotation_level === 'failure')
    .map((item) => item.message);
}

// Empty server-side step history alone is ambiguous. Limit assigned-runner
// recovery to the read-only test matrices, never a writer or release job.
function hostedTest(job) {
  const label = job.labels?.[0];
  return (
    job.runner_group_name === 'GitHub Actions' &&
    Number.isSafeInteger(job.runner_id) &&
    job.runner_id > 0 &&
    job.runner_name === `GitHub Actions ${job.runner_id}` &&
    job.labels?.length === 1 &&
    /^(?:macos-\d+(?:-intel)?|ubuntu-\d+\.\d+|windows-\d+)$/.test(label) &&
    [
      `Test (Bun on ${label})`,
      `Rust CI/CD / Test (${label})`,
      `Rust CI/CD (main) / Test (${label})`,
    ].includes(job.name)
  );
}

function retryReason(request, job) {
  if (
    !Array.isArray(job.steps) ||
    !['failure', 'cancelled'].includes(job.conclusion)
  ) {
    return;
  }
  if (!job.steps.length && [null, ''].includes(job.runner_name)) {
    const errors = diagnostics(request, job);
    if (
      errors.length &&
      errors.every((message) => missingRunner.test(message))
    ) {
      return 'unassigned hosted runner';
    }
    return;
  }
  if (!hostedTest(job)) {
    return;
  }
  if (!job.steps.length && job.conclusion === 'cancelled') {
    const errors = diagnostics(request, job);
    if (
      errors.length === 1 &&
      /^The job has exceeded the maximum execution time of \d+m\d+s$/.test(
        errors[0]
      )
    ) {
      return 'assigned test runner timed out without reported steps';
    }
  }
  const setup = job.steps.findIndex(
    (step) => step.name === 'Setup Bun' && step.conclusion === 'failure'
  );
  if (
    job.conclusion === 'failure' &&
    setup >= 0 &&
    job.steps.every(
      (step, index) =>
        index === setup ||
        step.conclusion === 'skipped' ||
        (step.conclusion === 'success' &&
          (index < setup || /^(?:Post |Complete job$)/.test(step.name)))
    )
  ) {
    const errors = diagnostics(request, job);
    if (errors.length === 1 && errors[0] === 'TypeError: fetch failed') {
      return 'Bun setup fetch failed';
    }
  }
}

function propagatedFailure(request, job, retryable) {
  if (
    !gates.has(job.name) ||
    !Array.isArray(job.steps) ||
    job.conclusion !== 'failure'
  ) {
    return false;
  }
  const scope = (name) => name.split(' / ').slice(0, -1).join(' / ');
  const related = retryable.filter(
    (item) =>
      scope(item.name) === scope(job.name) ||
      (job.name === 'JavaScript Stage' && scope(item.name) === 'Security')
  );
  if (!related.length) {
    return false;
  }
  const failed = job.steps.filter(
    (step) => !['success', 'skipped'].includes(step.conclusion)
  );
  if (
    failed.length !== 1 ||
    failed[0].name !== 'Check aggregate pipeline status' ||
    failed[0].conclusion !== 'failure'
  ) {
    return false;
  }
  const errors = diagnostics(request, job).filter(
    (message) => message !== 'Process completed with exit code 1.'
  );
  if (related.every(hostedTest)) {
    const expected = related.map((item) => `required test: ${item.conclusion}`);
    return (
      errors.some((message) => expected.includes(message)) &&
      errors.every(
        (message) =>
          expected.includes(message) ||
          (job.name.endsWith(' / Rust Stage') &&
            message === 'required build: skipped')
      )
    );
  }
  // The server calls the job cancelled but reports abandoned to downstream
  // gates. The Rust package build also depends on the missing test or lint.
  return (
    errors.some((message) =>
      /^(?:required )?[\w-]+: (?:abandoned|cancelled|failure)$/.test(message)
    ) &&
    errors.every(
      (message) =>
        /^(?:required )?[\w-]+: (?:abandoned|cancelled|failure)$/.test(
          message
        ) ||
        (job.name.endsWith(' / Rust Stage') &&
          message === 'required build: skipped')
    )
  );
}

export function recover(run, request = api, log = console.log) {
  if (run?.conclusion !== 'failure' || ![1, 2, 3].includes(run.run_attempt)) {
    return;
  }
  if (
    ![run.id, run.workflow_id].every(Number.isSafeInteger) ||
    !run.head_sha ||
    !run.head_branch ||
    !run.event
  ) {
    throw new Error('Missing workflow run identity');
  }
  const endpoint = `actions/runs/${run.id}`;
  const retryable = [];
  const failed = [];
  for (const job of attemptJobs(request, endpoint, run.run_attempt)) {
    if (['success', 'skipped'].includes(job.conclusion)) {
      continue;
    }
    debug('Checking job', {
      id: job.id,
      conclusion: job.conclusion,
      runner: job.runner_id,
      started: job.started_at,
      completed: job.completed_at,
      steps: job.steps?.length,
      check: job.check_run_url,
    });
    const reason = retryReason(request, job);
    if (reason) {
      log(`Job ${job.id}: ${reason}.`);
      retryable.push(job);
    } else {
      failed.push(job);
    }
  }
  const other = failed
    .filter((job) => !propagatedFailure(request, job, retryable))
    .map((job) => job.id);
  const ids = retryable.map((job) => job.id);
  if (!retryable.length || other.length) {
    log(`No retry. Eligible jobs [${ids}], independent failures [${other}].`);
    return;
  }
  log(
    `Hosted infrastructure failures in jobs [${ids}] in run ${run.id}, attempt ${run.run_attempt}.`
  );
  if (run.run_attempt === 3) {
    throw new Error(
      `Automatic retries exhausted. Check job diagnostics before running gh run rerun ${run.id} --failed`
    );
  }

  // Never restart a stale release or race a manual retry.
  const query = new globalThis.URLSearchParams({
    branch: run.head_branch,
    event: run.event,
    per_page: '1',
  });
  const latest = request(`actions/workflows/${run.workflow_id}/runs?${query}`)
    .workflow_runs[0];
  if (latest?.id !== run.id || latest.head_sha !== run.head_sha) {
    return log('Run superseded.');
  }
  if (
    run.event !== 'pull_request' &&
    request(`branches/${encodeURIComponent(run.head_branch)}`).commit.sha !==
      run.head_sha
  ) {
    return log('Branch moved.');
  }
  if (run.event === 'pull_request') {
    // A new commit need not trigger a path-filtered workflow.
    const pull = run.pull_requests?.[0];
    if (!Number.isSafeInteger(pull?.number)) {
      return log('No linked pull request.');
    }
    const currentPull = request(`pulls/${pull.number}`);
    if (currentPull.state !== 'open' || currentPull.head.sha !== run.head_sha) {
      return log('Pull request changed.');
    }
  }
  const current = request(endpoint);
  if (
    current.id !== run.id ||
    current.head_sha !== run.head_sha ||
    current.status !== 'completed' ||
    current.conclusion !== 'failure' ||
    current.run_attempt !== run.run_attempt
  ) {
    return log('Attempt changed.');
  }
  request(`${endpoint}/rerun-failed-jobs`, 'POST');
  log(`Requested a retry of failed jobs and dependents for run ${run.id}.`);
}

if (import.meta.main) {
  recover(
    JSON.parse(readFileSync(process.env.GITHUB_EVENT_PATH, 'utf8')).workflow_run
  );
}
