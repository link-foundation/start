import { describe, it } from 'bun:test';
import assert from 'node:assert/strict';
import {
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { resolve } from 'node:path';
import { YAML } from 'bun';
import { spawnSync } from 'node:child_process';
import { checkJavaScriptFirst } from '../../scripts/check-javascript-first.mjs';
import {
  checkFeatureChanges,
  checkRegressionPairs,
  featureChangePaths,
} from '../../scripts/check-feature-parity.mjs';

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
        "${{ github.event_name == 'pull_request' && 'macos-26-intel' || 'macos-26' }}",
        'windows-2025',
      ]);
    }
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

  it('runs the dependency graph probe on pull requests and main pushes', () => {
    const dependencyReview =
      workflows()['security.yml'].jobs['dependency-review'];
    assert.equal(
      dependencyReview.if,
      "github.event_name == 'pull_request' || (github.event_name == 'push' && github.ref == 'refs/heads/main')"
    );
  });

  it.skipIf(process.platform === 'win32')(
    'explains a dependency graph skip on pull requests and a failure on main',
    () => {
      const dependencyReview =
        workflows()['security.yml'].jobs['dependency-review'];
      const probe = dependencyReview.steps.find((step) => step.id === 'graph');
      assert.ok(probe, 'dependency review must check graph access');
      const fakeApi = `gh() {
      printf 'HTTP/2.0 %s\n' "$MOCK_HTTP_STATUS"
      test "$MOCK_HTTP_STATUS" = 200
    }`;
      const directory = mkdtempSync(resolve(tmpdir(), 'start-graph-test-'));
      const workflowOutput = resolve(directory, 'output');
      try {
        for (const [event, http, expectedStatus, output, message] of [
          ['pull_request', '200', 0, 'enabled=true', ''],
          ['push', '200', 0, 'enabled=true', ''],
          [
            'pull_request',
            '403',
            0,
            'enabled=false',
            '::notice::Skipping dependency review',
          ],
          [
            'push',
            '403',
            1,
            '',
            '::error::GitHub denied dependency graph access',
          ],
          [
            'pull_request',
            '503',
            1,
            '',
            '::error::Dependency graph API failed',
          ],
        ]) {
          writeFileSync(workflowOutput, '');
          const result = spawnSync('bash', ['-c', `${fakeApi}\n${probe.run}`], {
            encoding: 'utf8',
            env: {
              ...process.env,
              GITHUB_EVENT_NAME: event,
              GITHUB_OUTPUT: workflowOutput,
              GITHUB_REPOSITORY: 'owner/repo',
              MOCK_HTTP_STATUS: http,
            },
          });
          assert.equal(result.status, expectedStatus, result.output?.join(''));
          assert.equal(readFileSync(workflowOutput, 'utf8').trim(), output);
          assert.ok(result.stdout.includes(message), result.stdout);
          if (http === '403') {
            assert.match(
              result.stdout,
              /Enable Dependency graph under Settings > Advanced Security for owner\/repo using a repository administrator account, then re-run the Security workflow/
            );
          }
        }
      } finally {
        rmSync(directory, { recursive: true, force: true });
      }
    }
  );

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

  for (const result of ['failure', 'cancelled', 'skipped']) {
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
