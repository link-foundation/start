#!/usr/bin/env bun
/** Parse all workflow YAML, including new files, to guard the coordinated Rust entries. */
import { YAML } from 'bun';
import { readdirSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('..', import.meta.url));
const RUST_WORKFLOW = './.github/workflows/rust.yml';
const SECURITY_WORKFLOW = './.github/workflows/security.yml';
const PULL_REQUEST_RUST = 'rust-stage';
const MAIN_RUST = 'rust-main';
const rustCallers = new Set([PULL_REQUEST_RUST, MAIN_RUST]);
const compact = (expression) => String(expression).replace(/\s/g, '');
const asList = (value) =>
  value === undefined ? [] : Array.isArray(value) ? value : [value];

function includesRustLanguage(value) {
  if (typeof value === 'string') {
    return value
      .toLowerCase()
      .split(/[\s,]+/)
      .includes('rust');
  }
  if (value && typeof value === 'object') {
    return Object.values(value).some(includesRustLanguage);
  }
  return false;
}

export function checkJavaScriptFirst(workflows) {
  const errors = [];
  const js = workflows['js.yml'];
  const rust = workflows['rust.yml'];
  if (!js || !rust) {
    return ['js.yml and rust.yml are required'];
  }
  if (Object.keys(rust.on || {}).join(',') !== 'workflow_call') {
    errors.push(
      'rust.yml must have only workflow_call; independent events bypass JavaScript'
    );
  }
  for (const trigger of ['push', 'pull_request']) {
    const event = js.on?.[trigger];
    if (!event || event.paths || event['paths-ignore']) {
      errors.push(`js.yml ${trigger} must run without path filters`);
    }
  }
  const gate = js.jobs?.['pipeline-status'];
  const call = js.jobs?.[PULL_REQUEST_RUST];
  const mainCall = js.jobs?.[MAIN_RUST];
  if (
    js.jobs?.security?.uses !== SECURITY_WORKFLOW ||
    js.jobs.security.if !== "github.event_name == 'pull_request'" ||
    !Object.hasOwn(workflows['security.yml']?.on || {}, 'workflow_call')
  ) {
    errors.push('Pull requests must run Security within JavaScript CI');
  }
  if (
    !call ||
    call.uses !== RUST_WORKFLOW ||
    call.name !== 'Rust CI/CD' ||
    asList(call.needs).join(',') !== 'pipeline-status' ||
    compact(call.if) !==
      "${{!cancelled()&&(github.ref!='refs/heads/main'||github.event_name=='pull_request')&&needs.pipeline-status.result=='success'}}" ||
    call.concurrency?.['cancel-in-progress'] !== false
  ) {
    errors.push(
      'Rust on pull requests must require successful pipeline-status and never cancel Rust'
    );
  }
  if (
    !mainCall ||
    mainCall.uses !== RUST_WORKFLOW ||
    asList(mainCall.needs).length !== 0 ||
    compact(mainCall.if) !==
      "${{github.ref=='refs/heads/main'&&github.event_name!='pull_request'}}" ||
    mainCall.concurrency?.['cancel-in-progress'] !== false
  ) {
    errors.push(
      'Default-branch Rust must start without JavaScript dependencies'
    );
  }
  if (
    !js.jobs?.['syntax-check']?.steps?.some(
      (step) => step.run === 'bun scripts/check-js-syntax.mjs'
    )
  ) {
    errors.push('JavaScript syntax must be checked with Bun');
  }
  if (!gate || gate.name !== 'JavaScript Stage' || gate.if !== 'always()') {
    errors.push(
      'JavaScript Stage must aggregate results even after cancellation'
    );
  }
  const required = [
    'syntax-check',
    'lint',
    'test',
    'coverage',
    'parity',
    'dependency-freshness',
    'detect-changes',
    'version-check',
    'changeset-check',
    'security',
  ];
  const gateSteps = JSON.stringify(gate?.steps || []);
  for (const name of required) {
    if (!asList(gate?.needs).includes(name) || !js.jobs?.[name]) {
      errors.push(`JavaScript Stage is missing required ${name}`);
    }
  }
  if (
    !gateSteps.includes(
      'check-stage-status.mjs --required syntax-check,lint,test,coverage,parity'
    ) ||
    !gateSteps.includes(
      '--required-on-pr detect-changes,version-check,dependency-freshness,security'
    ) ||
    !gateSteps.includes('--required-on-js-change changeset-check') ||
    !gateSteps.includes("github.event_name == 'pull_request'")
  ) {
    errors.push(
      'JavaScript Stage must reject skipped/cancelled required checks'
    );
  }
  if (js.jobs?.parity?.if !== undefined) {
    errors.push('parity must always run regardless of changed paths');
  }
  const paritySteps = JSON.stringify(js.jobs?.parity?.steps || []);
  for (const helper of [
    'check-javascript-first.mjs',
    'check-feature-parity.mjs',
    'generate-rust.mjs --check',
    'shared-golden.js',
  ]) {
    if (!paritySteps.includes(helper)) {
      errors.push(`JavaScript parity job must run ${helper}`);
    }
  }
  for (const [filename, workflow] of Object.entries(workflows)) {
    for (const [name, job] of Object.entries(workflow.jobs || {})) {
      if (
        filename === 'js.yml' &&
        !rustCallers.has(name) &&
        name !== 'pipeline-status' &&
        !asList(gate?.needs).includes(name)
      ) {
        errors.push(`JavaScript Stage must collect ${name}`);
      }
      const allowedNodeJob =
        filename === 'js.yml' &&
        ['release', 'instant-release', 'dependency-freshness'].includes(name);
      for (const step of job.steps || []) {
        if (step.uses?.startsWith('actions/setup-node@') && !allowedNodeJob) {
          errors.push(`${filename}/${name}: set up Bun for project JavaScript`);
        }
        if (
          /\bnode\s+(?:\.\.\/)?(?:scripts|experiments|js)\//.test(step.run) ||
          (/\b(?:npm\s+(?:ci|install|run|audit)|npx)\b/.test(step.run) &&
            !(
              filename === 'security.yml' &&
              name === 'npm-audit' &&
              step['working-directory'] === 'js' &&
              step.run ===
                'npm audit --package-lock-only --ignore-scripts --audit-level=high'
            ))
        ) {
          errors.push(`${filename}/${name}: run project JavaScript with Bun`);
        }
      }
      const serialized = JSON.stringify(job);
      if (
        serialized.includes('START_RELEASE_SSH_KEY') &&
        (job.environment !== 'release-main' ||
          !String(job.if).includes("github.ref == 'refs/heads/main'"))
      ) {
        errors.push(
          `${filename}/${name} must restrict release key access to the main-only environment`
        );
      }
      const startsRust =
        /\bcargo\b|\brustc\b|\brustup\b|rust-toolchain|cargo-audit|cargo-tarpaulin/.test(
          serialized
        ) ||
        (serialized.includes('codeql-action') &&
          (includesRustLanguage(job.strategy?.matrix) ||
            (job.steps || []).some((step) =>
              includesRustLanguage(step.with?.languages)
            )));
      if (startsRust && filename !== 'rust.yml') {
        errors.push(
          `${filename}/${name} can start Rust outside the gated workflow`
        );
      }
      if (
        job.uses?.includes('/rust.yml') &&
        !(filename === 'js.yml' && rustCallers.has(name))
      ) {
        errors.push(
          `${filename}/${name} is an unauthorized Rust workflow caller`
        );
      }
      const prSecurity =
        filename === 'js.yml' &&
        name === 'security' &&
        job.uses === SECURITY_WORKFLOW;
      if (
        job.uses?.includes('.github/workflows/') &&
        !job.uses.endsWith('/rust.yml') &&
        !prSecurity
      ) {
        errors.push(
          `${filename}/${name}: review new reusable workflow before admitting it to the gate`
        );
      }
      if (
        filename === 'rust.yml' &&
        job.concurrency &&
        job.concurrency['cancel-in-progress'] !== false
      ) {
        errors.push(`${filename}/${name} must not cancel a gated Rust job`);
      }
      if (
        filename !== 'rust.yml' &&
        job.concurrency?.['cancel-in-progress'] === true
      ) {
        errors.push(`${filename}/${name} must never cancel main`);
      }
    }
  }
  if (
    !JSON.stringify(rust.jobs?.['test-parity']?.steps).includes(
      'check-feature-parity.mjs'
    )
  ) {
    errors.push('Rust must independently verify the feature manifest');
  }
  return errors;
}

if (resolve(process.argv[1] || '') === fileURLToPath(import.meta.url)) {
  const directory = resolve(root, '.github/workflows');
  const workflows = Object.fromEntries(
    readdirSync(directory)
      .filter((name) => /\.ya?ml$/.test(name))
      .map((name) => [
        name,
        YAML.parse(readFileSync(resolve(directory, name), 'utf8')),
      ])
  );
  const errors = checkJavaScriptFirst(workflows);
  const pkg = JSON.parse(
    readFileSync(resolve(root, 'js/package.json'), 'utf8')
  );
  if (pkg.type !== 'module' || !pkg.engines?.bun) {
    errors.push('The JavaScript package must declare ESM and Bun support');
  }
  for (const error of errors) {
    console.error(`::error::${error}`);
  }
  process.exitCode = errors.length ? 1 : 0;
  if (!errors.length) {
    console.log(
      'Pull requests gate Rust on JavaScript success. Main runs both suites together.'
    );
  }
}
