#!/usr/bin/env bun
/** Minimal red/green reproduction, optionally using an earlier committed module. */
import assert from 'node:assert/strict';
import path from 'node:path';
import Module from 'node:module';
import { execFileSync } from 'node:child_process';
import { SessionState } from '../js/src/lib/session-probe.js';

const filename = path.resolve(import.meta.dir, '../js/src/lib/execution-resume.js');
const baseline = process.argv.find((arg) => arg.startsWith('--baseline='))?.slice(11);
let resume;
if (baseline) {
  const source = execFileSync('git', ['show', `${baseline}:js/src/lib/execution-resume.js`], { encoding: 'utf8' });
  // The committed baseline is CommonJS and keeps its original loader.
  const earlier = new Module(filename);
  earlier.filename = filename;
  earlier.paths = Module._nodeModulePaths(path.dirname(filename));
  earlier._compile(source, filename);
  resume = earlier.exports;
} else {
  resume = await import(filename);
}
const record = { uuid: 'repro-198', command: 'printf original', options: {
  isolated: 'docker', isolationMode: 'detached', sessionName: 'box', commandHandoff: true,
} };
const plan = resume.buildResumePlan(record, 'printf replacement', { state: SessionState.STOPPED, alive: false });
console.log(JSON.stringify({ baseline: baseline || 'working tree', mode: plan.mode, commands: plan.steps.map((s) => s.args[0]) }, null, 2));
assert.equal(plan.mode, resume.ResumeMode.DOCKER_START, 'A handoff-capable container must not snapshot its writable layer');
assert.ok(!plan.steps.some((step) => step.args[0] === 'commit'));
