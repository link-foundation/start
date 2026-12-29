import { describe, it } from 'bun:test';
import assert from 'node:assert/strict';
import {
  mkdirSync,
  mkdtempSync,
  copyFileSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { resolve } from 'node:path';
import { YAML } from 'bun';
import {
  checkGraph,
  probeGraph,
} from '../../scripts/check-dependency-graph.mjs';
import { spawnSync } from 'node:child_process';
import { checkJavaScriptFirst } from '../../scripts/check-javascript-first.mjs';
import {
  checkFeatureChanges,
  checkRegressionPairs,
  featureChangePaths,
} from '../../scripts/check-feature-parity.mjs';

const { Response } = globalThis;
const root = resolve(import.meta.dirname, '../..');
function workflows() {
  return Object.fromEntries(
    readdirSync(resolve(root, '.github/workflows'))
      .filter((name) => name.endsWith('.yml'))
      .map((name) => [
        name,
        YAML.parse(
          readFileSync(resolve(root, '.github/workflows', name), 'utf8')
        ),
      ])
  );
}

describe('JavaScript first CI gate', () => {
  it('checks thresholds only after successful measurement and keeps failure evidence', () => {
    const files = workflows();
    for (const name of ['js.yml', 'rust.yml']) {
      const steps = files[name].jobs.coverage.steps;
      const measurement = steps.find((step) => step.id === 'coverage');
      assert.match(measurement.run, /set -o pipefail/);
      assert.equal(measurement['continue-on-error'], undefined);
      const threshold = steps.find(
        (step) => step.name === 'Enforce coverage threshold'
      );
      assert.equal(threshold.if, undefined); // Actions defaults to success().
      const upload = steps.find((step) =>
        step.uses?.startsWith('actions/upload-artifact@')
      );
      assert.match(
        upload.if,
        /!cancelled\(\) && steps.coverage.outcome != 'skipped'/
      );
      assert.equal(upload.with['if-no-files-found'], 'error');
    }
  });

  it('runs the isolated Rust echo tests on the provisioned Linux runner', () => {
    const steps = workflows()['rust.yml'].jobs.test.steps;
    const echo = steps.find((step) =>
      step.run?.includes('--test echo_integration')
    );
    assert.equal(echo.if, "runner.os == 'Linux'");
    assert.match(echo.run, /-- --ignored\b/);
    assert.equal(echo['continue-on-error'], undefined);
  });

  it('uses the push comparison base for both feature checks', () => {
    const files = workflows();
    for (const [name, job] of [
      ['js.yml', 'parity'],
      ['rust.yml', 'test-parity'],
    ]) {
      const jobs = files[name].jobs;
      const detect = jobs['detect-changes'];
      assert.equal(detect.permissions.actions, 'read');
      assert.match(
        detect.outputs['compare-base'],
        /steps.changes.outputs.compare-base/
      );
      assert.ok(jobs[job].needs.includes('detect-changes'));
      const step = jobs[job].steps.find(
        (item) => item.run === 'bun scripts/check-feature-parity.mjs'
      );
      assert.match(
        step.env.PARITY_BASE_SHA,
        /needs.detect-changes.outputs.compare-base/
      );
    }
  });

  it('validates every current workflow using parsed YAML', () => {
    assert.deepEqual(checkJavaScriptFirst(workflows()), []);
  });

  it('requires real clink only in the database integration steps', () => {
    const files = workflows();
    for (const name of ['js.yml', 'rust.yml']) {
      const steps = files[name].jobs.test.steps;
      const database = steps.filter(
        (step) => step.env?.START_REQUIRE_CLINK === '1'
      );
      assert.equal(database.length, 1);
      assert.match(database[0].run, /clink --version/);
      assert.match(database[0].run, /regression[-_]231/);
      assert.match(database[0].run, /execution-store-clink|regression_253/);
      assert.ok(!steps.some((step) => step.run?.includes('--global clink')));
    }
  });

  it('keeps native macOS tests in both stages when ARM runners are scarce', () => {
    const files = workflows();
    for (const name of ['js.yml', 'rust.yml']) {
      assert.deepEqual(files[name].jobs.test.strategy.matrix.os, [
        'ubuntu-26.04',
        "${{ github.event_name == 'schedule' && 'macos-26' || 'macos-26-intel' }}",
        'windows-2025',
      ]);
    }
  });

  it('keeps CodeQL analysis complete on reruns and compile-only fixtures', () => {
    const files = workflows();
    for (const job of [
      files['security.yml'].jobs.codeql,
      files['rust.yml'].jobs['rust-codeql'],
    ]) {
      const init = job.steps.find(
        (step) => step.uses === 'github/codeql-action/init@v4'
      );
      assert.equal(init.with['trap-caching'], false);
      const analyze = job.steps.find(
        (step) => step.uses === 'github/codeql-action/analyze@v4'
      );
      assert.match(
        analyze.env.CODEQL_ACTION_EXTRA_OPTIONS,
        /interpret-results/
      );
      const gate = job.steps.find((step) =>
        step.run?.includes('scripts/check-codeql-results.mjs')
      );
      assert.ok(gate.run.includes(analyze.with.output.split('/').pop()));
      assert.equal(gate.if, '!cancelled()');
      assert.ok(job.steps.indexOf(gate) > job.steps.indexOf(analyze));
    }
    const manifest = readFileSync(
      resolve(root, 'experiments/resource-ownership/Cargo.toml'),
      'utf8'
    );
    assert.match(manifest, /publish = false/);
    assert.match(manifest, /path = "rejected.rs"/);
  });

  it('installs the Intel terminal binaries without running package scripts', () => {
    const steps = workflows()['js.yml'].jobs.test.steps;
    const terminals = steps.find((step) => step.id === 'terminals');
    assert.equal(
      YAML.parse(terminals.with.condarc).skip_run_link_scripts,
      true
    );
  });

  it('bounds Rust compilation and execution separately before the job deadline', () => {
    const job = workflows()['rust.yml'].jobs.test;
    const compile = job.steps.find((step) => step.run?.includes('--no-run'));
    const run = job.steps.find((step) => step.name === 'Run tests');
    assert.ok(compile && run);
    assert.ok(job.steps.indexOf(compile) < job.steps.indexOf(run));
    assert.equal(compile.run, `${run.run} --no-run`);
    assert.equal(run.run, 'cargo test --locked --all-features --verbose');
    assert.ok(compile['timeout-minutes'] > 0 && run['timeout-minutes'] > 0);
    assert.ok(
      compile['timeout-minutes'] + run['timeout-minutes'] <
        job['timeout-minutes']
    );
  });

  it('compares the gated Rust findings against both main baselines', () => {
    const steps = workflows()['rust.yml'].jobs['rust-codeql'].steps;
    const init = steps.find(
      (step) => step.uses === 'github/codeql-action/init@v4'
    );
    assert.equal(init.with['build-mode'], 'none');
    const config = YAML.parse(
      readFileSync(resolve(root, init.with['config-file']), 'utf8')
    );
    const snapshots = config['paths-ignore'].filter((path) =>
      path.endsWith('.rs')
    );
    assert.equal(snapshots.length, 3);
    for (const path of snapshots) {
      assert.match(path, /^docs\/case-studies\//);
      assert.ok(readFileSync(resolve(root, path)).length);
    }
    const analysis = steps.find(
      (step) => step.uses === 'github/codeql-action/analyze@v4'
    );
    const upload = steps.find(
      (step) => step.uses === 'github/codeql-action/upload-sarif@v4'
    );
    assert.ok(analysis && upload);
    assert.notEqual(analysis.with?.upload, false);
    assert.equal(upload.if, "github.event_name == 'pull_request'");
    assert.equal(
      upload.with.category,
      '.github/workflows/security.yml:codeql/language:rust'
    );
    assert.ok(steps.indexOf(analysis) < steps.indexOf(upload));
  });

  it('requires the graph probe on every Security run and reviews enabled PRs', () => {
    const jobs = workflows()['security.yml'].jobs;
    const job = jobs['dependency-review'];
    assert.equal(job.if, undefined);
    const probe = job.steps.find((step) => step.id === 'graph');
    assert.equal(probe.run, 'bun scripts/check-dependency-graph.mjs');
    assert.match(probe.env.COMPARE_BASE, /github.event.before \|\| github.sha/);
    assert.equal(
      job.steps.at(-1).if,
      "github.event_name == 'pull_request' && steps.graph.outputs.enabled == 'true'"
    );
    assert.match(
      jobs['pipeline-status'].steps.at(-1).run,
      /--required [^ ]*dependency-review/
    );
  });

  it('only skips a confirmed disabled graph on PRs and directs main to an administrator', async () => {
    const directory = mkdtempSync(resolve(tmpdir(), 'start-graph-test-'));
    const output = resolve(directory, 'output');
    const env = {
      GITHUB_OUTPUT: output,
      GITHUB_REPOSITORY: 'owner/repo',
      GITHUB_EVENT_NAME: 'pull_request',
    };
    const denied = (message) => () =>
      Response.json({ message }, { status: 403 });
    try {
      const disabled = denied(
        'Dependency graph is disabled for this repository.'
      );
      // Capture the workflow command so a simulated denial cannot annotate CI.
      const notices = [];
      await checkGraph(env, disabled, (message) => notices.push(message));
      assert.equal(notices.length, 1);
      assert.match(notices[0], /^::notice::Skipping dependency review/);
      assert.match(notices[0], /Both lockfile audits still run/);
      assert.equal(readFileSync(output, 'utf8'), 'enabled=false\n');
      writeFileSync(output, '');
      await assert.rejects(
        checkGraph(env, denied('Resource not accessible by integration')),
        /HTTP 403/
      );
      await assert.rejects(
        checkGraph({ ...env, GITHUB_EVENT_NAME: 'push' }, disabled),
        /administrator must enable Dependency graph/
      );
      assert.equal(readFileSync(output, 'utf8'), '');
      await checkGraph(env, () => Response.json([]));
      assert.equal(readFileSync(output, 'utf8'), 'enabled=true\n');
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  });

  it('retries transient graph failures and fails closed on inconclusive responses', async () => {
    for (const request of [
      () =>
        Response.json({ message: 'API rate limit exceeded' }, { status: 403 }),
      () => Response.json({}, { status: 429 }),
      () =>
        Response.json(
          { message: 'Dependency graph is disabled' },
          { status: 503 }
        ),
      () => new Response('bad gateway'),
      () => Response.json([{}]),
      () => {
        throw new Error('reset');
      },
    ]) {
      const waits = [];
      await assert.rejects(
        probeGraph(request, (ms) => waits.push(ms)),
        /Dependency graph API failed/
      );
      assert.equal(waits.length, 2);
    }
    const replies = [
      Response.json({}, { status: 429, headers: { 'retry-after': '7' } }),
      Response.json([
        {
          change_type: 'added',
          manifest: 'package.json',
          ecosystem: 'npm',
          name: 'test',
          version: '1',
        },
      ]),
    ];
    assert.equal(
      await probeGraph(
        () => replies.shift(),
        (ms) => assert.equal(ms, 7000)
      ),
      'enabled'
    );
  });

  for (const [name, mutate] of [
    [
      'independent Rust PR trigger',
      (files) => {
        files['rust.yml'].on.pull_request = {};
      },
    ],
    [
      'removed successful-stage condition',
      (files) => {
        files['js.yml'].jobs['rust-stage'].if = 'always()';
      },
    ],
    [
      'an alternative that bypasses the successful stage',
      (files) => {
        files['js.yml'].jobs['rust-stage'].if =
          "${{ !cancelled() && needs.pipeline-status.result == 'success' || true }}";
      },
    ],
    [
      'a JavaScript dependency on main Rust',
      (files) => {
        files['js.yml'].jobs['rust-main'].needs = ['pipeline-status'];
      },
    ],
    [
      'main Rust admitting pull requests',
      (files) => {
        files['js.yml'].jobs['rust-main'].if =
          "${{ github.ref == 'refs/heads/main' || github.event_name == 'pull_request' }}";
      },
    ],
    [
      'a Node project script in a new workflow',
      (files) => {
        files['new.yml'] = {
          jobs: { checks: { steps: [{ run: 'node scripts/example.mjs' }] } },
        };
      },
    ],
    [
      'Rust-only path filter',
      (files) => {
        files['js.yml'].on.pull_request.paths = ['js/**'];
      },
    ],
    [
      'Rust security matrix bypass',
      (files) => {
        files['security.yml'].jobs.codeql.strategy.matrix.language.push('rust');
      },
    ],
    [
      'direct Rust CodeQL bypass',
      (files) => {
        files['new.yml'] = {
          jobs: {
            scan: {
              steps: [
                {
                  uses: 'github/codeql-action/init@v4',
                  with: { languages: 'rust' },
                },
              ],
            },
          },
        };
      },
    ],
    [
      'comma-delimited Rust CodeQL bypass',
      (files) => {
        files['new.yml'] = {
          jobs: {
            scan: {
              steps: [
                {
                  uses: 'github/codeql-action/init@v4',
                  with: { languages: 'javascript-typescript,rust' },
                },
              ],
            },
          },
        };
      },
    ],
    [
      'Rust CodeQL matrix include bypass',
      (files) => {
        files['security.yml'].jobs.codeql.strategy.matrix = {
          include: [{ language: 'rust' }],
        };
      },
    ],
    [
      'independent Rustup tooling',
      (files) => {
        files['new.yml'] = {
          jobs: {
            install: {
              steps: [{ run: 'rustup toolchain install stable' }],
            },
          },
        };
      },
    ],
    [
      'release key outside main environment',
      (files) => {
        delete files['js.yml'].jobs.release.environment;
      },
    ],
    [
      'a new ungated Rust workflow',
      (files) => {
        files['new.yml'] = {
          on: { push: {} },
          jobs: { build: { steps: [{ run: 'cargo build' }] } },
        };
      },
    ],
    [
      'conditional parity',
      (files) => {
        files['js.yml'].jobs.parity.if = 'false';
      },
    ],
    [
      'skipped pull-request Security workflow',
      (files) => {
        files['js.yml'].jobs.security.if = 'false';
      },
    ],
    [
      'skipped pull-request checks in the JavaScript gate',
      (files) => {
        const step = files['js.yml'].jobs['pipeline-status'].steps.at(-1);
        step.run = step.run.replace(
          '--required-on-pr detect-changes,version-check,dependency-freshness,security',
          ''
        );
      },
    ],
  ]) {
    it(`rejects ${name}`, () => {
      const files = workflows();
      mutate(files);
      assert.ok(checkJavaScriptFirst(files).length > 0);
    });
  }

  for (const result of ['failure', 'cancelled', 'abandoned', 'skipped']) {
    it(`rejects a ${result} required JavaScript check`, () => {
      const check = spawnSync(
        process.execPath,
        [resolve(root, 'scripts/check-stage-status.mjs'), '--required', 'test'],
        {
          env: {
            ...process.env,
            NEEDS_JSON: JSON.stringify({ test: { result } }),
          },
        }
      );
      assert.equal(check.status, 1);
    });
  }

  it.skipIf(process.platform === 'win32')(
    'rejects cancelled, missing and skipped link and workflow checks',
    () => {
      for (const name of ['links.yml', 'workflows.yml']) {
        const gate = workflows()[name].jobs['pipeline-status'];
        const run = (result) =>
          spawnSync('bash', ['-c', gate.steps.at(-1).run], {
            cwd: root,
            env: {
              ...process.env,
              NEEDS_JSON: JSON.stringify(
                Object.fromEntries(gate.needs.map((job) => [job, { result }]))
              ),
            },
          }).status;
        assert.equal(run('success'), 0);
        for (const result of ['failure', 'cancelled', 'skipped', undefined]) {
          assert.equal(run(result), 1);
        }
      }
    }
  );

  it('requires Rust version and fragment evidence on PRs and a successful main build', () => {
    const gate = workflows()['rust.yml'].jobs['pipeline-status'];
    const run = (main, changed, version, changelog, build) => {
      const needs = Object.fromEntries(
        gate.needs.map((job) => [job, { result: 'success' }])
      );
      needs['detect-changes'].outputs = { 'any-rust-code-changed': changed };
      needs['version-check'].result = version;
      needs.changelog.result = changelog;
      needs.build.result = build;
      const args = gate.steps.at(-1).run.replaceAll("'", '').split(/\s+/);
      return spawnSync(process.execPath, args.slice(1), {
        cwd: root,
        env: {
          ...process.env,
          IS_MAIN: String(main),
          IS_PULL_REQUEST: String(!main),
          NEEDS_JSON: JSON.stringify(needs),
        },
      }).status;
    };
    assert.equal(run(false, 'false', 'success', 'skipped', 'skipped'), 0);
    assert.equal(run(false, 'true', 'success', 'skipped', 'skipped'), 1);
    assert.equal(run(false, 'true', 'skipped', 'success', 'skipped'), 1);
    assert.equal(run(false, undefined, 'success', 'success', 'skipped'), 1);
    assert.equal(run(true, 'false', 'skipped', 'skipped', 'skipped'), 1);
    assert.equal(run(true, 'false', 'skipped', 'skipped', 'success'), 0);
  });

  it('opens the gate only after all required checks succeed', () => {
    const check = spawnSync(
      process.execPath,
      [resolve(root, 'scripts/check-stage-status.mjs'), '--required', 'test'],
      {
        env: {
          ...process.env,
          NEEDS_JSON: JSON.stringify({
            test: { result: 'success' },
            release: { result: 'skipped' },
          }),
        },
      }
    );
    assert.equal(check.status, 0);
  });

  it('requires applicable pull-request checks and allows unrelated changesets to skip', () => {
    const required = (changed, version, changeset, security = 'success') =>
      spawnSync(
        process.execPath,
        [
          resolve(root, 'scripts/check-stage-status.mjs'),
          '--required',
          'test',
          '--required-on-pr',
          'detect-changes,version-check,security',
          '--required-on-js-change',
          'changeset-check',
        ],
        {
          env: {
            ...process.env,
            IS_PULL_REQUEST: 'true',
            NEEDS_JSON: JSON.stringify({
              test: { result: 'success' },
              'detect-changes': {
                result: 'success',
                outputs: { 'any-js-code-changed': changed },
              },
              'version-check': { result: version },
              'changeset-check': { result: changeset },
              security: { result: security },
            }),
          },
        }
      ).status;
    assert.equal(required(undefined, 'success', 'skipped'), 1);
    assert.equal(required('true', 'success', 'success'), 0);
    assert.equal(required('false', 'success', 'skipped'), 0);
    assert.equal(required('true', 'success', 'skipped'), 1);
    assert.equal(required('false', 'skipped', 'skipped'), 1);
    assert.equal(required('false', 'success', 'skipped', 'skipped'), 1);
  });

  const releaseCheck = (isMain, release, test = 'success') =>
    spawnSync(
      process.execPath,
      [
        resolve(root, 'scripts/check-stage-status.mjs'),
        '--required',
        'test',
        '--release',
        'release:test',
      ],
      {
        encoding: 'utf8',
        env: {
          ...process.env,
          IS_MAIN: String(isMain),
          NEEDS_JSON: JSON.stringify({
            test: { result: test },
            release: { result: release },
          }),
        },
      }
    );

  it('fails a main push whose release was skipped after its needs passed', () => {
    // Every main release was silently skipped since #234 (issue #240).
    const check = releaseCheck(true, 'skipped');
    assert.equal(check.status, 1);
    assert.match(check.stderr, /release was skipped on a main push/);
    // The terms of the release condition are printed for the next skip.
    assert.match(check.stdout, /needs\.test\.result=success/);
    assert.match(check.stdout, /release: skipped; expected to run: true/);
  });

  it('accepts a skipped release outside main pushes and a run release on main', () => {
    assert.equal(releaseCheck(false, 'skipped').status, 0);
    assert.equal(releaseCheck(true, 'success').status, 0);
  });

  it('rejects a change to only one implementation of a feature', () => {
    const features = [
      {
        id: 'sample',
        javascript: { implementation: ['js/source.js'], tests: ['js/test.js'] },
        rust: { implementation: ['rust/source.rs'], tests: ['rust/test.rs'] },
      },
    ];
    assert.equal(checkFeatureChanges(features, ['rust/source.rs']).length, 1);
    assert.equal(checkFeatureChanges(features, ['js/source.js']).length, 1);
    assert.deepEqual(
      checkFeatureChanges(features, ['js/source.js', 'rust/test.rs']),
      []
    );
  });

  it('treats generated Rust regenerated by a translator bump as no change', () => {
    const features = [
      {
        id: 'generated',
        javascript: { implementation: ['js/source.mjs'], tests: [] },
        rust: { implementation: ['rust/generated.rs'], tests: [] },
      },
    ];
    const generated = [
      { javascript: 'js/source.mjs', rust: 'rust/generated.rs' },
    ];
    assert.deepEqual(
      checkFeatureChanges(features, ['rust/generated.rs'], generated),
      []
    );
    assert.deepEqual(
      checkFeatureChanges(
        features,
        ['js/source.mjs', 'rust/generated.rs'],
        generated
      ),
      []
    );
    assert.equal(
      checkFeatureChanges(features, ['rust/generated.rs']).length,
      1
    );
  });

  it('excludes only the original module conversion regardless of merge strategy', () => {
    const files = {
      'js/before.js': 'a b',
      'js/module.js': 'a b',
      'js/after.js': 'a b',
      'js/mode.js': 'a b',
    };
    const diff = [
      ':100644 100644 c b M',
      'js/before.js',
      ':100644 100644 a b M',
      'js/module.js',
      ':100644 100644 a c M',
      'js/after.js',
      ':100644 100755 a b M',
      'js/mode.js',
      ':100644 100644 a b M',
      'rust/evidence.rs',
      '',
    ].join('\0');
    assert.deepEqual(featureChangePaths(diff, files), [
      'js/before.js',
      'js/after.js',
      'js/mode.js',
      'rust/evidence.rs',
    ]);
  });

  it('keeps both halves of a regression test under one feature', () => {
    const feature = (id, js, rust) => ({
      id,
      javascript: { implementation: [], tests: js },
      rust: { implementation: [], tests: rust },
    });
    assert.equal(
      checkRegressionPairs([
        feature('a', ['js/test/regression-193.js'], []),
        feature('b', [], ['rust/tests/regression_193.rs']),
      ]).length,
      1
    );
    assert.deepEqual(
      checkRegressionPairs([
        feature(
          'a',
          ['js/test/regression-201.js'],
          ['rust/tests/regression_201.rs']
        ),
        feature('b', [], ['rust/tests/regression_201.rs']),
      ]),
      []
    );
    const manifest = JSON.parse(
      readFileSync(resolve(root, 'parity/features.json'), 'utf8')
    );
    assert.deepEqual(checkRegressionPairs(manifest.features), []);
  });

  it('counts both JS test extensions, diagnoses gaps and rejects missing inventories', () => {
    const dir = mkdtempSync(resolve(tmpdir(), 'start-test-counts-'));
    try {
      for (const path of ['js/test', 'rust', 'scripts']) {
        mkdirSync(resolve(dir, path), { recursive: true });
      }
      for (const script of [
        'scripts/check-test-parity.mjs',
        'scripts/parity-threshold.mjs',
      ]) {
        copyFileSync(resolve(root, script), resolve(dir, script));
      }
      const check = () =>
        spawnSync(process.execPath, ['scripts/check-test-parity.mjs'], {
          cwd: dir,
          encoding: 'utf8',
        });
      assert.equal(check().status, 1);
      writeFileSync(resolve(dir, 'js/test/a.js'), 'it("one", fn)');
      writeFileSync(resolve(dir, 'js/test/b.mjs'), 'test("two", fn)');
      writeFileSync(resolve(dir, 'rust/test.rs'), '#[test] fn one() {}');
      const result = check();
      assert.equal(result.status, 0, result.stderr);
      assert.equal(JSON.parse(result.stdout.split('\n')[0]).javascript, 2);
      assert.match(result.stdout, /::notice::Counted 1 Rust and 2 JavaScript/);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('requires diagnostic artifacts when the corresponding probe ran', () => {
    const files = workflows();
    for (const name of ['js.yml', 'rust.yml', 'links.yml']) {
      const steps = Object.values(files[name].jobs).flatMap(
        (job) => job.steps ?? []
      );
      const uploads = steps.filter((step) =>
        step.uses?.startsWith('actions/upload-artifact@')
      );
      assert.ok(uploads.length);
      for (const step of uploads) {
        assert.equal(step.with['if-no-files-found'], 'error', step.name);
        if (step.with.name.startsWith('issue-')) {
          const id = `probe${step.with.name.split('-')[1]}`;
          assert.ok(steps.some((probe) => probe.id === id));
          assert.ok(step.if.includes(`steps.${id}.outcome != 'skipped'`));
        }
      }
    }
  });

  it('keeps workflow mappings explicit for Zizmor source locations', () => {
    for (const name of Object.keys(workflows())) {
      const source = readFileSync(
        resolve(root, '.github/workflows', name),
        'utf8'
      );
      assert.doesNotMatch(source, /^ *[\w-]+: +[&*][\w-]+ *(?:#.*)?$/m, name);
    }
  });

  it('gates Rust on pull requests and starts both suites on main', () => {
    const files = workflows();
    assert.deepEqual(Object.keys(files['rust.yml'].on), ['workflow_call']);
    const call = files['js.yml'].jobs['rust-stage'];
    assert.equal(call.uses, './.github/workflows/rust.yml');
    assert.deepEqual(call.needs, ['pipeline-status']);
    assert.match(call.if, /needs\.pipeline-status\.result == 'success'/);
    assert.equal(call.concurrency['cancel-in-progress'], false);
    const mainCall = files['js.yml'].jobs['rust-main'];
    assert.equal(mainCall.uses, call.uses);
    assert.deepEqual(mainCall.permissions, call.permissions);
    assert.deepEqual(mainCall.with, call.with);
    assert.equal(mainCall.needs, undefined);
    assert.match(mainCall.if, /github\.ref == 'refs\/heads\/main'/);
    assert.match(mainCall.if, /github\.event_name != 'pull_request'/);
  });

  it('always runs JavaScript and its behavioral parity gate on Rust-only changes', () => {
    const js = workflows()['js.yml'];
    for (const trigger of ['push', 'pull_request']) {
      assert.equal(js.on[trigger].paths, undefined);
      assert.equal(js.on[trigger]['paths-ignore'], undefined);
    }
    assert.ok(js.jobs.parity);
    assert.equal(js.jobs.parity.if, undefined);
  });
});
