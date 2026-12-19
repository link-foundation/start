/** Attempt-scoped evidence for logical executions sharing a UUID and log. */
import fs from 'node:fs';
import { appendLogFile, readLogTail } from './isolation-log-utils.js';

const TERMINAL_FIELDS = [
  'endTimeSource',
  'observedAt',
  'staleDetectedAt',
  'containerStartedAt',
  'containerState',
  'containerRemovedObservedAt',
  'exitReason',
  'oomKilled',
  'memoryExhausted',
  'memoryExhaustedReason',
  'cgroupMemory',
];

function activityPath(record) {
  return `${record.logPath}.attempt-${record.attempt.number}.activity`;
}

function readAttemptActivity(record) {
  if (!record.attempt || !record.logPath) {
    return record;
  }
  let fd;
  try {
    fd = fs.openSync(activityPath(record), 'r');
    const buffer = Buffer.alloc(128);
    const length = fs.readSync(fd, buffer, 0, buffer.length, 0);
    const at = buffer.subarray(0, length).toString().trim();
    if (
      Number.isFinite(Date.parse(at)) &&
      Date.parse(at) >= Date.parse(record.attempt.startedAt)
    ) {
      record.attempt = { ...record.attempt, lastOutputAt: at };
    }
  } catch {
    // Quiet, missing, or unreadable output is not evidence of task progress.
  } finally {
    if (fd !== undefined) {
      fs.closeSync(fd);
    }
  }
  return record;
}

/** Number of the record's current attempt: 1 until it is resumed. */
function currentAttemptNumber(record) {
  return (
    record?.attempt?.number ||
    (Number(record?.options?.resumeCount) || 0) +
      (Number(record?.options?.recoveryAttempts) || 0) +
      1
  );
}

/** Number the next attempt of `record` gets (`START_ATTEMPT`, issue #230). */
function nextAttemptNumber(record) {
  return currentAttemptNumber(record) + 1;
}

function createAttempt(record, plan) {
  let logOffset = null;
  if (record.logPath) {
    try {
      logOffset = fs.statSync(record.logPath).size;
    } catch (error) {
      if (error.code === 'ENOENT') {
        logOffset = 0;
      }
    }
  }
  return {
    number: nextAttemptNumber(record),
    startedAt: new Date().toISOString(),
    logOffset,
    lastOutputAt: null,
    launchAcceptedAt: null,
    watcherAttachedAt: null,
    mode: plan.mode,
    previousSessionName: record.options?.sessionName || null,
    sessionName: plan.newSessionName || plan.sessionName,
  };
}

function archiveAttempt(record) {
  readAttemptActivity(record);
  const snapshot = {
    ...(record.attempt || {
      number: currentAttemptNumber(record),
      startedAt: record.options?.resumedAt || record.startTime,
      logOffset: null,
    }),
    command: record.command,
    sessionName: record.options?.sessionName || null,
    containerId: record.options?.containerId || null,
    containerError: record.options?.containerError || null,
    status: record.status,
    exitCode: record.exitCode,
    endTime: record.endTime,
    ...(record.options?.stopRequestedAt
      ? { stopRequestedAt: record.options.stopRequestedAt }
      : {}),
    ...(record.options?.exitEvidence
      ? { exitEvidence: { ...record.options.exitEvidence } }
      : {}),
  };
  for (const field of TERMINAL_FIELDS) {
    if (record[field] !== undefined) {
      snapshot[field] = record[field];
    }
    record[field] = undefined;
  }
  record.attemptHistory = [...(record.attemptHistory || []), snapshot];
  delete record.options.containerError;
}

function appendLifecycle(record, event, details = {}) {
  if (!record.logPath || !record.attempt) {
    return;
  }
  appendLogFile(
    record.logPath,
    `\n[Start Command Lifecycle] ${JSON.stringify({
      event,
      at: new Date().toISOString(),
      uuid: record.uuid,
      attemptNumber: record.attempt.number,
      ...record.attempt,
      ...details,
    })}\n`
  );
}

function patchAttempt(store, record, fields) {
  if (typeof store.patchAttempt === 'function') {
    return store.patchAttempt(record.uuid, record.attempt.number, fields);
  }
  // Compatibility for consumers injecting a minimal in-memory store.
  const current = store.get(record.uuid) || record;
  if (current.attempt?.number !== record.attempt.number) {
    return null;
  }
  current.attempt = { ...current.attempt, ...fields };
  store.save(current);
  return current;
}

function readAttemptLogTail(record, bytes) {
  if (
    !record.logPath ||
    (record.attempt && record.attempt.logOffset === null)
  ) {
    return null;
  }
  return readLogTail(record.logPath, bytes, record.attempt?.logOffset || 0);
}

function enrichAttemptHistory(record, enrich, bytes) {
  return (record.attemptHistory || []).map((attempt, index, history) => {
    const next = history[index + 1];
    const end = next ? next.logOffset : record.attempt?.logOffset;
    const bounded =
      Number.isSafeInteger(attempt.logOffset) &&
      attempt.logOffset >= 0 &&
      Number.isSafeInteger(end) &&
      end >= attempt.logOffset;
    const tail =
      record.logPath && bounded
        ? readLogTail(record.logPath, bytes, attempt.logOffset, end)
        : null;
    const input = {
      ...attempt,
      options: {
        exitEvidence: attempt.exitEvidence,
        stopRequestedAt: attempt.stopRequestedAt,
      },
    };
    const output = enrich(input, tail);
    if (output.options?.exitEvidence) {
      output.exitEvidence = output.options.exitEvidence;
    }
    delete output.options;
    return output;
  });
}

export {
  enrichAttemptHistory,
  activityPath,
  appendLifecycle,
  archiveAttempt,
  createAttempt,
  currentAttemptNumber,
  nextAttemptNumber,
  patchAttempt,
  readAttemptActivity,
  readAttemptLogTail,
};
