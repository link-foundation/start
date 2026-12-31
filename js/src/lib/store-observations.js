/** Immutable batches let polls publish small observations without competing for
 * executions.lock. Readers overlay them; the next writer folds them into lino.
 * Only fields owned by the probe cross this boundary, never the displayed record. */
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { hasActiveLaunch } from './launch-owner.js';
import { LockManager } from './store-lock.js';
import { atomicWrite } from './atomic-write.js';
import { pausedOptions, clearedPauseOptions } from './execution-pause.js';

function identity(r) {
  return [
    r.uuid,
    r.startTime,
    r.attempt?.number ?? null,
    r.options?.sessionName ?? null,
    r.options?.resumeCount ?? null,
  ];
}

// Checked again by overlay when a writer holds executions.lock. A resume
// or a new owner between the inspect and the fold invalidates the exit.
function reservation(r) {
  const { launchOwner, containerId } = r.options;
  return [
    r.attempt?.startedAt ?? null,
    launchOwner?.hostname ?? null,
    launchOwner?.pid ?? null,
    containerId ?? null,
  ];
}

function observation(stored, reported, stopped = false) {
  const change = { key: identity(stored) };
  if (
    stored.status !== 'executing' &&
    !stored.containerState &&
    reported.containerState === 'removed'
  ) {
    change.removed = reported.containerRemovedObservedAt;
  }
  if (reported.pauseReconciled) {
    const { paused, pausedAt, unpausedAt } = reported.options;
    change.pause = {
      paused,
      at: paused ? pausedAt : unpausedAt,
      previous: stored.options.pausedAt || stored.options.unpausedAt || null,
    };
  }
  if (
    stopped ||
    (stored.options?.launchPending &&
      reported.options?.launchPending === false &&
      reported.status === 'executed')
  ) {
    const { exitCode, endTime, endTimeSource, observedAt } = reported;
    change.exit = {
      ...(stopped ? { stopped: true } : { reservation: reservation(stored) }),
      exitCode,
      endTime,
      endTimeSource,
      observedAt,
      containerId: reported.options.containerId,
      containerStartedAt: reported.containerStartedAt,
    };
  }
  return change.removed || change.pause || change.exit ? change : null;
}

function publish(
  store,
  changes,
  suffix = '.json',
  batch = `${Date.now()}-${crypto.randomUUID()}`
) {
  if (!changes.length || !store.appFolder) {
    return;
  }
  const dir = path.join(store.appFolder, 'observations');
  fs.mkdirSync(dir, { recursive: true });
  atomicWrite(path.join(dir, `${batch}${suffix}`), JSON.stringify(changes));
}

function queueObservations(store, stored, reported) {
  try {
    publish(
      store,
      stored.map((r, i) => observation(r, reported[i])).filter(Boolean)
    );
  } catch (error) {
    store.log?.(`Could not queue status observations: ${error.message}`);
  }
}

// A stop is durable as soon as the batch is published. A rejection can
// arrive before or after a writer folds it. Order the undo after its request
// even within one clock tick, and only undo our own marker.
export function requestStop(store, record) {
  const key = identity(record);
  const previous = record.options.stopRequestedAt ?? null;
  const now = Math.max(Date.now(), (Date.parse(previous) || 0) + 1);
  const at = new Date(now).toISOString();
  const batch = `${now}-${crypto.randomUUID()}`;
  publish(store, [{ key, stop: { previous, at } }], '.json', batch);
  store.log?.(`Queued stop intent for ${record.uuid}`);
  const ownsIntent = () => {
    const current = store.get(record.uuid);
    return (
      current &&
      sameAttempt(current, record) &&
      current.options.stopRequestedAt === at
    );
  };
  if (!ownsIntent()) {
    throw new Error('Execution or stop intent changed before dispatch');
  }
  return () => {
    if (ownsIntent()) {
      publish(
        store,
        [{ key, stop: { previous: at, at: previous } }],
        '.undo.json',
        batch
      );
    }
  };
}

export function queuePauseEnd(store, record, endedBy) {
  const pause = {
    paused: false,
    previous: record.options.pausedAt || null,
    at: new Date().toISOString(),
    endedBy,
  };
  publish(store, [{ key: identity(record), pause }]);
}

function apply(record, { key, removed, pause, exit, stop }) {
  if (!record || JSON.stringify(identity(record)) !== JSON.stringify(key)) {
    return;
  }
  const opts = record.options;
  if (stop && (opts.stopRequestedAt ?? null) === stop.previous) {
    if (stop.at === null) {
      delete opts.stopRequestedAt;
    } else {
      opts.stopRequestedAt = stop.at;
    }
  }
  if (
    exit &&
    opts.launchPending &&
    record.status === 'executing' &&
    (exit.stopped ||
      (!hasActiveLaunch(record) &&
        JSON.stringify(reservation(record)) ===
          JSON.stringify(exit.reservation)))
  ) {
    record.status = 'executed';
    record.exitCode = exit.exitCode;
    record.endTime = exit.endTime;
    record.endTimeSource = exit.endTimeSource;
    record.observedAt = exit.observedAt ?? undefined;
    opts.launchPending = false;
    if (exit.containerStartedAt) {
      record.containerStartedAt = exit.containerStartedAt;
    }
    if (exit.containerId) {
      opts.containerId = exit.containerId;
    }
  }
  if (removed && record.status !== 'executing' && !record.containerState) {
    record.containerState = 'removed';
    record.containerRemovedObservedAt = removed;
  }
  if (
    pause &&
    (opts.pausedAt || opts.unpausedAt || null) === pause.previous &&
    Boolean(opts.paused) !== pause.paused
  ) {
    record.options = pause.paused
      ? pausedOptions(opts, { at: pause.at })
      : clearedPauseOptions(opts, pause.endedBy || 'reconcile', pause.at);
  }
}

function batches(store, suffix) {
  const dir = path.join(store.appFolder, 'observations');
  try {
    return fs
      .readdirSync(dir)
      .filter((name) => name.endsWith(suffix))
      .sort()
      .map((name) => path.join(dir, name));
  } catch {
    return [];
  }
}

function overlay(store, records) {
  const files = batches(store, '.json');
  if (!files.length) {
    return [];
  }
  const byId = new Map(records.map((r) => [r.uuid, r]));
  const applied = [];
  for (const file of files) {
    try {
      for (const change of JSON.parse(fs.readFileSync(file, 'utf8'))) {
        apply(byId.get(change.key[0]), change);
      }
      applied.push(file);
    } catch (error) {
      store.log(`Skipped observation batch: ${error.message}`);
    }
  }
  return applied;
}

function retire(store, files) {
  for (const file of files) {
    try {
      if (store.useLinks) {
        fs.renameSync(file, `${file}.links`);
      } else {
        fs.unlinkSync(file);
      }
    } catch (error) {
      store.log(`Could not retire observations: ${error.message}`);
    }
  }
}

function sameAttempt(a, b) {
  return JSON.stringify(identity(a)) === JSON.stringify(identity(b));
}

// A deliberate resume may clear a stop it already saw. A stale plan cannot
// drop an intent published while the launcher waited for executions.lock.
export function canReserveLaunch(current, previous) {
  return (
    current &&
    !hasActiveLaunch(current) &&
    sameAttempt(current, previous) &&
    current.options.stopRequestedAt === previous.options.stopRequestedAt
  );
}

// The watcher or a poll can finish this attempt while the launcher waits
// for the lock. Keep its terminal facts, including the actual exit code.
function mergeLaunch(current, record) {
  // A stale watcher can finish after another writer has folded the intent.
  if (
    current.options.stopRequestedAt &&
    !record.options.stopRequestedAt &&
    sameAttempt(current, record)
  ) {
    record = Object.assign(
      Object.create(Object.getPrototypeOf(record)),
      record,
      {
        options: {
          ...record.options,
          stopRequestedAt: current.options.stopRequestedAt,
        },
      }
    );
  }
  if (
    record.options.launchPending !== false ||
    record.status !== 'executing' ||
    current.status === 'executing' ||
    !sameAttempt(current, record)
  ) {
    return record;
  }
  current.options = {
    ...record.options,
    ...current.options,
    launchPending: false,
  };
  if (record.options.containerId) {
    current.options.containerId = record.options.containerId;
  }
  if (current.attempt && record.attempt?.launchAcceptedAt) {
    current.attempt.launchAcceptedAt = record.attempt.launchAcceptedAt;
  }
  return current;
}
export {
  mergeLaunch,
  observation,
  publish,
  queueObservations,
  overlay,
  retire,
  sameAttempt,
};

// Serialize clink separately and re-read after acquiring its lock so a late
// writer cannot restore a deleted record or an earlier attempt.
export function mirror(store, lock, ids, launch = false) {
  lock?.release();
  if (!store.useLinks) {
    return true;
  }
  const links = new LockManager(`${store.linksDbPath}.lock`);
  try {
    if (!links.acquire(launch ? 1 : undefined)) {
      publish(
        store,
        ids.map((uuid) => ({ key: [uuid] })),
        '.links'
      );
      return false;
    }
    const files = launch ? [] : batches(store, '.links');
    const uncommitted = ids.length ? [] : batches(store, '.json');
    if (!ids.length && !files.length && !uncommitted.length) {
      return true;
    }
    const pending = new Set(ids);
    for (const file of [...files, ...uncommitted]) {
      for (const { key } of JSON.parse(fs.readFileSync(file, 'utf8'))) {
        pending.add(key[0]);
      }
    }
    const current = new Map(store.readLinoRecords().map((r) => [r.uuid, r]));
    let ok = true;
    for (const uuid of pending) {
      const record = current.get(uuid);
      const synced = record
        ? store.writeLinksRecord(record)
        : store.deleteLinksRecord(uuid);
      if (!synced) {
        ok = false;
      }
    }
    if (ok) {
      for (const file of files) {
        fs.unlinkSync(file);
      }
    }
    return ok;
  } catch (error) {
    store.log(`Could not update links: ${error.message}`);
    return false;
  } finally {
    links.release();
  }
}
