import { describe, it } from 'bun:test';
import { YAML } from 'bun';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { gunzipSync } from 'node:zlib';
import { resolve } from 'node:path';
import { api, recover } from '../../scripts/recover-runners.mjs';

const root = resolve(import.meta.dirname, '../..');
const evidence = resolve(root, 'dev/log/issues/303/pulls/304');
const read = (name) => readFileSync(resolve(evidence, name));
const run = JSON.parse(read('main.json'));
const original = JSON.parse(gunzipSync(read('main-jobs.json.gz')));

// Replay the API records from both stages. Never contact GitHub in tests.
function replay({
  jobs = original.jobs,
  current = run,
  branch = run.head_sha,
  pull = { state: 'open', head: { sha: run.head_sha } },
  latest = run,
  event = run,
  annotations,
  total = jobs.length,
} = {}) {
  const writes = [];
  const request = (path, method) => {
    if (method === 'POST') {
      writes.push(path);
      return;
    }
    if (path.endsWith('/jobs')) {
      return [
        { total_count: total, jobs: jobs.slice(0, 30) },
        { total_count: total, jobs: jobs.slice(30) },
      ];
    }
    if (path.endsWith('/annotations')) {
      const id = path.split('/').at(-2);
      return [annotations?.[id] ?? JSON.parse(read(`annotations-${id}.json`))];
    }
    if (path.startsWith('actions/workflows/')) {
      return { workflow_runs: [latest] };
    }
    if (path.startsWith('branches/')) {
      return { commit: { sha: branch } };
    }
    if (path === 'pulls/304') {
      return pull;
    }
    assert.equal(path, 'actions/runs/52026717847');
    return current;
  };
  recover(event, request, () => {});
  return writes;
}

describe('hosted runner recovery', () => {
  it('retries only the failed jobs and dependents of the recorded dual-stage outage', () => {
    assert.deepEqual(replay(), ['actions/runs/52026717847/rerun-failed-jobs']);
  });

  it('requires the server annotation and an empty runner and step list', () => {
    for (const change of [
      { runner_name: 'host' },
      { steps: [{ conclusion: 'failure' }] },
      { steps: undefined },
      { conclusion: 'timed_out' },
    ]) {
      const jobs = original.jobs.map((job) =>
        job.id === 160865692289 ? { ...job, ...change } : job
      );
      assert.deepEqual(replay({ jobs }), []);
    }
    assert.deepEqual(replay({ annotations: { 160865692289: [] } }), []);
  });

  it('never retries independent failures or unrelated cancellations', () => {
    for (const conclusion of [
      'failure',
      'cancelled',
      'action_required',
      'timed_out',
    ]) {
      assert.deepEqual(
        replay({
          jobs: [...original.jobs, { ...original.jobs[0], id: 42, conclusion }],
        }),
        []
      );
    }
    const jobs = original.jobs.map((job) =>
      job.id === 160876292878
        ? { ...job, steps: [{ name: 'Checkout', conclusion: 'failure' }] }
        : job
    );
    assert.deepEqual(replay({ jobs }), []);
    assert.deepEqual(replay({ annotations: { 160876292878: [] } }), []);
  });

  it('refuses partial pages and superseded, restarted, cancelled or exhausted attempts', () => {
    assert.throws(
      () => replay({ event: { ...run, run_attempt: 3 } }),
      /retries exhausted/
    );
    assert.throws(
      () => replay({ total: original.jobs.length + 1 }),
      /Incomplete/
    );
    for (const options of [
      { event: { ...run, conclusion: 'cancelled' } },
      { branch: 'moved' },
      { current: { ...run, run_attempt: 2 } },
      { current: { ...run, status: 'queued' } },
      { latest: { ...run, id: run.id + 1 } },
      { latest: { ...run, head_sha: 'other' } },
    ]) {
      assert.deepEqual(replay(options), []);
    }
  });

  it('checks linked PR heads even when a new commit skipped a filtered workflow', () => {
    const event = {
      ...run,
      event: 'pull_request',
      pull_requests: [{ number: 304 }],
    };
    assert.equal(replay({ event }).length, 1);
    assert.deepEqual(
      replay({ event, pull: { state: 'open', head: { sha: 'other' } } }),
      []
    );
    assert.deepEqual(replay({ event, pull: { state: 'closed' } }), []);
    assert.deepEqual(replay({ event: { ...event, pull_requests: [] } }), []);
  });

  it('limits retries to transient reads and paginates jobs and annotations', () => {
    for (const path of ['runs/1/jobs', 'check-runs/2/annotations']) {
      let calls = 0;
      const get = (_, args) => {
        assert.ok(args.includes('--paginate') && args.includes('--slurp'));
        if (++calls === 1) {
          throw new Error('HTTP 503');
        }
        return '[[]]';
      };
      assert.deepEqual(
        api(path, 'GET', get, () => {}),
        [[]]
      );
      assert.equal(calls, 2);
    }
    for (const [method, message, expected] of [
      ['POST', 'HTTP 502', 1],
      ['GET', 'HTTP 403', 1],
      ['GET', 'unexpected EOF', 3],
    ]) {
      let calls = 0;
      assert.throws(() =>
        api(
          'runs/1',
          method,
          () => {
            calls++;
            throw new Error(message);
          },
          () => {}
        )
      );
      assert.equal(calls, expected);
    }
  });

  it('runs trusted code only and covers each independently triggered suite', () => {
    const workflow = YAML.parse(
      readFileSync(
        resolve(root, '.github/workflows/recover-runners.yml'),
        'utf8'
      )
    );
    assert.deepEqual(workflow.on.workflow_run.workflows, [
      'JavaScript CI/CD',
      'Security',
      'Broken Link Checker',
      'Workflows',
    ]);
    const job = workflow.jobs.recover;
    assert.equal(job.permissions.actions, 'write');
    assert.equal(job.steps[0].with.ref, '${{ github.sha }}');
    assert.equal(job.steps[0].with['persist-credentials'], false);
    assert.equal(job.steps.at(-1).run, 'bun scripts/recover-runners.mjs');
  });
});
