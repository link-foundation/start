/** Detached Docker setup. No signal or receipt travels over launcher stdout. */
import { performance } from 'node:perf_hooks';
import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { inspectOwnedDocker } from './status-probe.js';
import { hasActiveLaunch } from './launch-owner.js';

const control = '/run/start-control';
const events = '/run/start-events';

function directory(store, setup) {
  if (!store || !/^[a-f0-9-]{36}$/.test(setup.token)) {
    throw new Error('Docker setup requires execution tracking');
  }
  return path.resolve(store.appFolder, 'docker-setup', setup.token);
}

export function prepareSetup(store, record, seconds, attempt) {
  const setup = { token: randomUUID(), seconds, attempt };
  const dir = directory(store, setup);
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  for (const name of ['control', 'events']) {
    const child = path.join(dir, name);
    fs.mkdirSync(child);
    fs.chmodSync(child, name === 'events' ? 0o777 : 0o755);
  }
  for (const action of ['release', 'abort']) {
    const file = path.join(dir, action);
    fs.writeFileSync(file, `${action}\n`);
    fs.chmodSync(file, 0o644);
  }
  record.options.dockerSetup = setup;
  return { dir, seconds, start: performance.now() };
}

export function setupArgs({ dir, seconds }) {
  const script = fs.readFileSync(
    new URL('../../docker-setup.sh', import.meta.url),
    'utf8'
  );
  return {
    flags: [
      '--cidfile',
      path.join(dir, 'cid'),
      '--mount',
      `type=bind,src=${dir}/control,dst=${control},readonly`,
      '--mount',
      `type=bind,src=${dir}/events,dst=${events}`,
      '--entrypoint',
      '/bin/sh',
    ],
    prefix: ['-c', script, 'start-setup', control, events, String(seconds)],
  };
}

// Docker's CID file is the response channel. Keep the launcher event loop
// available for cancellation even when the client withholds its output.
export function runSetupClient(args, env) {
  return new Promise((resolve, reject) => {
    const child = spawn('docker', args, { env, stdio: 'ignore' });
    child.once('error', reject);
    child.once('close', (status) => resolve({ status }));
  });
}

export function setupContainerId({ dir }) {
  const id = read(dir, 'cid');
  if (!/^[a-f0-9]{64}$/.test(id)) {
    throw new Error('Docker did not publish a container ID');
  }
  return id;
}

function read(dir, file) {
  try {
    return fs.readFileSync(path.join(dir, file), 'utf8').trim();
  } catch (error) {
    if (error.code === 'ENOENT') {
      return null;
    }
    throw error;
  }
}

// Publish one complete decision with create-if-absent semantics, even across
// simultaneous callers and a crash before acknowledgement.
function decide(dir, action) {
  try {
    fs.linkSync(path.join(dir, action), path.join(dir, 'control', 'decision'));
  } catch (error) {
    if (error.code !== 'EEXIST') {
      throw error;
    }
  }
  return read(dir, 'control/decision') === action;
}

export function cancelSetup(store, record) {
  const setup = record?.options?.dockerSetup;
  if (setup) {
    const dir = directory(store, setup);
    decide(dir, 'abort');
    // A container may already have consumed release. Its own exit must win.
    return Boolean(read(dir, 'cid'));
  }
  return false;
}

// A launcher can die after Docker writes --cidfile but before the final save.
// Keep the stored snapshot unchanged for the writer's reservation comparison.
export function setupReservation(store, record) {
  const { dockerSetup, launchPending, containerId } = record.options || {};
  if (
    !dockerSetup ||
    !launchPending ||
    containerId ||
    hasActiveLaunch(record)
  ) {
    return record;
  }
  const id = read(directory(store, dockerSetup), 'cid');
  const copy = Object.assign(
    Object.create(Object.getPrototypeOf(record)),
    record
  );
  copy.options = { ...record.options, containerId: id };
  return copy;
}

export function finishSetupLaunch(setup, success) {
  if (!setup) {
    return;
  }
  if (!success) {
    decide(setup.dir, 'abort');
  }
  fs.writeFileSync(
    path.join(setup.dir, success ? 'accepted' : 'failed'),
    String(Math.round(performance.now() - setup.start))
  );
}

function receipts(dir, seconds) {
  // Never follow symlinks or read file contents supplied by the container.
  const times = {};
  let deadline = null;
  for (const name of fs.readdirSync(path.join(dir, 'events'))) {
    const match =
      /^(ready|released|started|aborted|cancelled|expired)-(\d{1,15})(?:-(\d{1,11}))?$/.exec(
        name
      );
    if (!match) {
      continue;
    }
    times[match[1]] = Number(match[2]);
    if (match[1] === 'ready') {
      deadline = (Number(match[3]) + seconds) * 1000;
    }
  }
  const timingsMs = {};
  if (times.ready !== undefined) {
    for (const [stage, at] of Object.entries(times)) {
      timingsMs[stage] = at - times.ready;
    }
  }
  return { timingsMs, deadline };
}

export function setupStatus(store, identifier) {
  const record = store?.get(identifier);
  const setup = record?.options.dockerSetup;
  if (!setup || setup.attempt !== (record.attempt?.number ?? 1)) {
    throw new Error('No current Docker setup');
  }
  const dir = directory(store, setup);
  const raw = read(dir, 'cid');
  const id = /^[0-9a-f]{64}$/.test(raw) ? raw : null;
  const state = id ? inspectOwnedDocker(record) : null;
  const verified = Boolean(id && state?.containerId === id);
  const decision = read(dir, 'control/decision');
  const { timingsMs, deadline } = receipts(dir, setup.seconds);
  const started = timingsMs.started !== undefined;
  const stopped =
    verified &&
    state.running === false &&
    ['exited', 'dead'].includes(state.status);
  const failed = read(dir, 'failed');
  const elapsed = failed ?? read(dir, 'accepted');
  const launcherError =
    failed !== null
      ? 'launch-failed'
      : elapsed === null && !hasActiveLaunch(record)
        ? 'launcher-lost'
        : null;
  const failure = ['expired', 'cancelled', 'aborted'].find(
    (key) => timingsMs[key] !== undefined
  );
  const setupError = failure ?? (!started && stopped ? 'interrupted' : null);
  let stage = 'launching';
  if (started) {
    stage = stopped ? 'finished' : 'started';
  } else if (setupError) {
    stage = setupError;
  } else if (launcherError) {
    stage = 'failed';
  } else if (decision) {
    stage = decision === 'abort' ? 'aborting' : 'releasing';
  } else if (verified && state.running && !state.paused && deadline) {
    stage = 'ready-for-setup';
  } else if (id && !verified) {
    stage = 'unverified';
  }
  const handle = [record.uuid, setup.attempt, id || setup.token].join(':');
  return {
    uuid: record.uuid,
    attempt: setup.attempt,
    containerId: id,
    verified,
    handle,
    stage,
    decision,
    setupDeadlineUnixMs: deadline,
    launcherElapsedMs: elapsed === null ? null : Number(elapsed),
    timingsMs,
    commandStarted: started,
    launcherError,
    setupError,
    workloadExitCode: started && stopped ? state.exitCode : null,
  };
}

export function setupAction(store, handle, action) {
  const uuid = handle.split(':')[0];
  const state = setupStatus(store, uuid);
  const record = store.get(uuid);
  const setup = record?.options.dockerSetup;
  // An abort issued before creation stays valid for this directory alone.
  const earlyAbort =
    action === 'abort' &&
    setup &&
    handle === [uuid, setup.attempt, setup.token].join(':');
  if (
    !setup ||
    (!earlyAbort && state.handle !== handle) ||
    record.uuid !== uuid ||
    state.attempt !== setup.attempt ||
    (!earlyAbort && state.containerId && !state.verified) ||
    (action === 'release' &&
      state.decision !== 'release' &&
      state.stage !== 'ready-for-setup')
  ) {
    throw new Error('Stale or unverified Docker setup');
  }
  const dir = directory(store, setup);
  if (
    (!earlyAbort && read(dir, 'cid') !== state.containerId) ||
    !decide(dir, action)
  ) {
    throw new Error('Conflicting Docker setup decision');
  }
  return setupStatus(store, uuid);
}

export async function setupQuery(store, options) {
  if (options.setupWait) {
    const end = performance.now() + 60000;
    while (performance.now() < end) {
      if (store?.get(options.setupWait)) {
        const state = setupStatus(store, options.setupWait);
        if (['launching', 'unverified'].includes(state.stage) === false) {
          return state;
        }
      }
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
    throw new Error('Docker setup wait elapsed');
  }
  if (options.setupStatus) {
    return setupStatus(store, options.setupStatus);
  }
  return setupAction(
    store,
    options.setupRelease || options.setupAbort,
    options.setupRelease ? 'release' : 'abort'
  );
}
