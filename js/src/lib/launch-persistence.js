/** Reserve before launch, and identify/stop a launch whose final save failed. */
import { getDockerCommand } from './docker-cleanup.js';
import { observation, publish } from './store-observations.js';
import { markLaunch } from './launch-owner.js';

// A lock timeout means the transaction never began. Retry the whole
// operation (including reservation checks), never a partially written file.
function retryLaunch(save) {
  try {
    return save();
  } catch (error) {
    if (error.message !== 'Failed to acquire lock for database write') {
      throw error;
    }
    if (process.env.START_DEBUG === '1') {
      console.error('[DEBUG] Retrying launch after store lock timeout');
    }
    return save();
  }
}

function reserveLaunch(store, record, previous) {
  markLaunch(record);
  if (typeof store.reserveLaunch === 'function') {
    retryLaunch(() => store.reserveLaunch(record, previous));
  } else {
    retryLaunch(() => store.save(record));
  }
}

function rollbackLaunch(store, previous) {
  try {
    store.save(previous);
  } catch {
    /* The durable reservation still names the session. */
  }
}

function failLaunchedPersistence(store, record, runner, error) {
  const name = record.options.sessionName;
  let stopped;
  try {
    stopped =
      record.options.isolated === 'docker'
        ? runner(getDockerCommand(), [
            'stop',
            record.options.dockerSetup ? record.options.containerId : name,
          ])
        : null;
  } catch {
    stopped = null;
  }
  const warning = {
    code: 'LAUNCH_PERSISTENCE_FAILED',
    uuid: record.uuid,
    containerName: name,
    running: !stopped?.success,
    error: error.message,
  };
  if (stopped?.success) {
    record.status = 'executed';
    record.exitCode = -1;
    record.endTime = new Date().toISOString();
    record.observedAt = record.endTime;
    record.endTimeSource = 'observed-at';
    record.options.launchPending = false;
    try {
      store.save(record, null, true);
    } catch {
      // The launcher must leave durable evidence even while the database
      // remains locked. A watcher that already finished wins on replay.
      try {
        if (!store.appFolder) {
          throw Error('Store has no recovery directory');
        }
        publish(store, [observation(record, record, true)]);
      } catch (recovery) {
        warning.recoveryError = recovery.message;
      }
    }
  }
  return JSON.stringify(warning);
}

export { retryLaunch, reserveLaunch, rollbackLaunch, failLaunchedPersistence };
