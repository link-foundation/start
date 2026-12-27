#!/usr/bin/env bun
/** Fail closed: cancelled or skipped required checks cannot open the next stage. */
const needs = JSON.parse(process.env.NEEDS_JSON || '{}');
const option = (name) => {
  const index = process.argv.indexOf(name);
  return index < 0 ? '' : process.argv[index + 1] || '';
};
const errors = [];
const isMain = process.env.IS_MAIN === 'true';
const requiredOptions = [option('--required')];
if (isMain) {
  requiredOptions.push(option('--required-on-main'));
}
if (process.env.IS_PULL_REQUEST === 'true') {
  requiredOptions.push(option('--required-on-pr'));
  for (const language of ['js', 'rust']) {
    const job = option(`--required-on-${language}-change`);
    if (!job) {
      continue;
    }
    const key = `any-${language}-code-changed`;
    const changed = needs['detect-changes']?.outputs?.[key];
    if (changed === 'true') {
      requiredOptions.push(job);
    } else if (changed !== 'false') {
      errors.push(`invalid or missing ${key}`);
    }
  }
}
const required = requiredOptions
  .flatMap((list) => list.split(','))
  .filter(Boolean);
// `--release <job>:<need>,<need>` names a release job and the jobs its `if`
// requires. A main push whose needs all succeeded must not skip it (#240).
const releases = option('--release')
  .split(';')
  .filter(Boolean)
  .map((spec) => {
    const [job, list = ''] = spec.split(':');
    return { job, needs: list.split(',').filter(Boolean) };
  });
for (const [name, job] of Object.entries(needs)) {
  if (job.result === 'abandoned') {
    console.log(
      `${name} was abandoned. Check the job's hosted runner allocation annotations before investigating test timeouts.`
    );
  }
  if (
    !required.includes(name) &&
    !['success', 'skipped'].includes(job.result)
  ) {
    errors.push(`${name}: ${job.result}`);
  }
}
for (const name of required) {
  if (needs[name]?.result !== 'success') {
    errors.push(`required ${name}: ${needs[name]?.result || 'missing'}`);
  }
}
if (!required.length || !Object.keys(needs).length) {
  errors.push('stage must declare required checks and receive needs');
}
// A skipped job logs nothing about its `if`, so print every term here.
console.log(`main push: ${isMain}`);
console.log(`needs: ${JSON.stringify(needs)}`);
for (const { job, needs: names } of releases) {
  const terms = names.map((name) => [name, needs[name]?.result || 'missing']);
  const ready = terms.every(([, result]) => result === 'success');
  const actual = needs[job]?.result || 'missing';
  const named = terms.map(([name, result]) => `needs.${name}.result=${result}`);
  console.log(
    `${job}: ${actual}; expected to run: ${isMain && ready}; ${named.join(' ')}`
  );
  if (isMain && ready && ['skipped', 'missing'].includes(actual)) {
    errors.push(
      `${job} was ${actual} on a main push although all of its needs succeeded; nothing was released`
    );
  }
}
if (errors.length) {
  for (const error of errors) {
    console.error(`::error::${error}`);
  }
  process.exitCode = 1;
} else {
  console.log(`Stage passed: ${required.join(', ')}`);
}
