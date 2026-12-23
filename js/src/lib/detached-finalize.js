/**
 * Detached completion finalizer (issue #170)
 *
 * A detached Docker session outlives the CLI process that started it: the
 * foreground `start` invocation returns as soon as the container is up, so
 * nobody is left to write the terminal state back into the execution store.
 * The record therefore stayed `executing` forever, with `exitCode: null` and
 * `endTime: null`, and every `--status` query had to re-derive the outcome from
 * scratch — fabricating `endTime` with `new Date()` in the process.
 *
 * The detached completion watcher (see `docker-cleanup.js`) now re-invokes this
 * module once the container is gone, handing over the facts it already read out
 * of a single `docker inspect`. This module is deliberately tiny and
 * dependency-light: it is executed as a short-lived child process on a host
 * whose CLI invocation is long gone, so it must never throw and never block.
 */

import path from 'node:path';
import {
  SHELL_VARS,
  describeExitCode,
  normalizeDockerTimestamp,
} from './docker-post-mortem.js';
import {
  shellQuote,
  FATAL_MARKER_TAIL_BYTES,
  readLogTail,
} from './isolation-log-utils.js';
import { CGROUP_SHELL_VARS, parseCgroupMemorySample } from './cgroup-memory.js';
import {
  readAttemptLogTail,
  appendLifecycle,
  readAttemptActivity,
} from './execution-attempt.js';
import {
  markContainerRemoved,
  CONTAINER_REMOVED_ENV,
} from './container-removal.js';
import {
  CGROUP_OOM_EXIT_REASON,
  invalidatedMemoryEvidence,
  isOomKillOfCommand,
  isQuotedExitEvidence,
  resolveExitReason,
  resolveMemoryExhaustion,
} from './exit-reason.js';
import { fromLog, recentOomDelta, sourceOf } from './exit-evidence.js';
import {
  OOM_FLAG_BLIND_NOTE,
  SELF_ABORT_EXIT_CODES,
  STICKY_OOM_NOTE,
} from './docker-cleanup.js';
import { ExecutionStore } from './execution-store.js';

/** Provenance markers for `endTime` (issue #170.2). */
const END_TIME_SOURCE = {
  /** `docker inspect .State.FinishedAt` — the container's own clock. */
  DOCKER_FINISHED_AT: 'docker-finished-at',
  /** The anchored `Finished:` line `start` itself wrote into the log. */
  LOG_FOOTER: 'log-footer',
  /** No real finish time exists: this is when the end was *observed*. */
  OBSERVED_AT: 'observed-at',
};

/**
 * `exitReason` of a record whose container exit the watcher never observed:
 * docker had no `FinishedAt` for it, so neither the exit code nor the end time
 * is a fact (issue #174).
 */
const WATCHER_LOST_CONTAINER = 'watcher-lost-container';

/**
 * Persist the terminal state of a detached execution.
 *
 * Purely additive with respect to the observation-vs-verdict discipline of
 * issues #148/#151/#162: `oomKilled` and `exitReason` are recorded as facts
 * next to the exit code, never as a substitute for it.
 *
 * @param {Object} options - Finalization input
 * @param {Object} options.store - An `ExecutionStore`
 * @param {string} options.executionId - UUID (or session name) of the record
 * @param {number|string|null} [options.exitCode] - `.State.ExitCode`
 * @param {boolean|string|null} [options.oomKilled] - `.State.OOMKilled`
 * @param {string|null} [options.startedAt] - `.State.StartedAt`
 * @param {string|null} [options.finishedAt] - `.State.FinishedAt`
 * @param {string|null} [options.containerError] - `.State.Error`
 * @param {boolean|string|null} [options.running] - `.State.Running`
 * @param {string|null} [options.cgroupMemory] - Last cgroup v2 sample of the
 *   watcher, `<memory.max> <memory.peak> <oom> <oom_kill>` (issue #182)
 * @param {boolean|string|null} [options.containerRemoved] - The watcher's own
 *   `docker rm -f` removed the container (issue #225)
 * @returns {{updated: boolean, reason?: string, record?: Object}} Outcome
 */
function finalizeDetachedExecution(options = {}) {
  const { store, executionId } = options;
  if (!store || !executionId) {
    return { updated: false, reason: 'missing-arguments' };
  }
  if (normalizeBoolean(options.running) === true) {
    // A running container has not finished: its record stays `executing`, and
    // `--status` keeps probing the live container (issue #174).
    return { updated: false, reason: 'still-running' };
  }

  let record;
  try {
    record = store.get(executionId);
  } catch {
    return { updated: false, reason: 'store-unreadable' };
  }
  if (!record) {
    return { updated: false, reason: 'record-not-found' };
  }
  const started = normalizeDockerTimestamp(options.startedAt);
  const attemptNumber = options.attemptNumber ?? null;
  if (
    record.attempt &&
    ((attemptNumber !== null &&
      Number(attemptNumber) !== record.attempt.number) ||
      (started && Date.parse(started) < Date.parse(record.attempt.startedAt)) ||
      (attemptNumber === null && !started))
  ) {
    return { updated: false, reason: 'stale-attempt' };
  }
  const containerRemoved = normalizeBoolean(options.containerRemoved) === true;
  const timedOut = normalizeBoolean(options.timedOut) === true;
  if (
    (record.status === 'timed_out' ||
      (record.status === 'executed' && !timedOut)) &&
    record.endTime
  ) {
    // Already finalized (e.g. a `--status` query got there first, or the
    // watcher ran twice after a resume). Only the removal can still be new.
    if (containerRemoved && record.containerState !== 'removed') {
      try {
        const marked = store.markContainerRemoved(
          record.uuid,
          new Date().toISOString()
        );
        if (marked) {
          return { updated: true, reason: 'container-removed', record: marked };
        }
      } catch {
        // Bookkeeping only: see the exit-0 contract of `main`.
      }
    }
    return { updated: false, reason: 'already-final', record };
  }

  const finishedAt = normalizeDockerTimestamp(options.finishedAt);
  const described = describeExitCode(options.exitCode);
  // Without a `FinishedAt`, `ExitCode=0` is Docker's zero value for a container
  // that has not finished — never an observed success (issue #174).
  const exitCode = described.code === 0 && !finishedAt ? null : described.code;
  if (record.options?.launchPending) {
    record.options.launchPending = false;
  }
  record.status = timedOut ? 'timed_out' : 'executed';
  if (exitCode !== null) {
    record.exitCode = exitCode;
  } else if (
    record.exitCode === null ||
    record.exitCode === undefined ||
    !finishedAt
  ) {
    record.exitCode = -1;
  }

  if (finishedAt) {
    record.endTime = new Date(finishedAt).toISOString();
    record.endTimeSource = END_TIME_SOURCE.DOCKER_FINISHED_AT;
  } else {
    // Docker has no finish time for this container (it never started, or it
    // was removed before we could look). Record *when we noticed*, and say so,
    // rather than passing observation time off as a finish time (issue #170.2).
    record.endTime = new Date().toISOString();
    record.endTimeSource = END_TIME_SOURCE.OBSERVED_AT;
    record.observedAt = record.endTime;
  }

  const startedAt = normalizeDockerTimestamp(options.startedAt);
  if (startedAt) {
    record.containerStartedAt = startedAt;
  }

  const oomKilled = normalizeBoolean(options.oomKilled);
  if (oomKilled !== null) {
    record.oomKilled = oomKilled;
  }

  // Counted by the kernel for this run only, unlike the sticky `OOMKilled`.
  const cgroupMemory = parseCgroupMemorySample(options.cgroupMemory);
  if (cgroupMemory) {
    record.cgroupMemory = cgroupMemory;
  }

  const logTail = record.logPath
    ? readAttemptLogTail(record, FATAL_MARKER_TAIL_BYTES)
    : null;
  record.options.exitEvidence = completionEvidence(
    logTail,
    record.exitCode,
    record.oomKilled,
    options.cgroupMemory,
    options.finishedAt
  );
  attachCompletionDiagnostics(record, logTail);

  const containerError = normalizeContainerError(options.containerError);
  if (containerError) {
    record.options = { ...(record.options || {}), containerError };
  }
  if (containerRemoved) {
    // The cleanup policy removed the container: say so, and keep its id as
    // history (issue #225).
    markContainerRemoved(record);
  }

  readAttemptActivity(record);
  try {
    store.save(record);
  } catch (err) {
    return { updated: false, reason: `save-failed: ${err.message}`, record };
  }
  appendLifecycle(record, 'terminal', {
    status: record.status,
    exitCode: record.exitCode,
    endTime: record.endTime,
    exitReason: record.exitReason || null,
    oomKilled: record.oomKilled ?? null,
    cgroupMemory: record.cgroupMemory || null,
  });
  return { updated: true, record };
}

/**
 * Derive exit diagnostics from the same evidence `--status` uses.
 * @param {Object} record - Execution record being finalized
 * @param {string|null} logTail - Attempt-scoped output
 */
function attachCompletionDiagnostics(record, logTail) {
  const input = recordExitInput(record, logTail);
  let exitReason;
  try {
    exitReason = resolveExitReason(input);
    const memory = resolveMemoryExhaustion(input);
    if (memory) {
      Object.assign(record, memory);
    } else if (invalidatedMemoryEvidence(record, input)) {
      delete record.memoryExhausted;
      delete record.memoryExhaustedReason;
    }
  } catch {
    // Diagnostic hints are best effort.
  }
  if (exitReason || !input.finishedAt) {
    record.exitReason = exitReason || WATCHER_LOST_CONTAINER;
  } else if (
    record.exitReason === CGROUP_OOM_EXIT_REASON ||
    isQuotedExitEvidence(record.exitReason, logTail)
  ) {
    delete record.exitReason;
  }
}

function recordExitInput(record, logTail) {
  return {
    exitCode: record.exitCode,
    logTail,
    oomKilled: record.oomKilled,
    cgroupMemory: record.cgroupMemory,
    exitEvidence: record.options?.exitEvidence,
    stopRequestedAt: record.options?.stopRequestedAt,
    finishedAt:
      record.endTimeSource === END_TIME_SOURCE.DOCKER_FINISHED_AT
        ? record.endTime
        : null,
  };
}

function completionEvidence(logTail, code, oomKilled, sample, finishedAt) {
  const logged = fromLog(logTail);
  return {
    daemonRestart: logged.daemonRestart,
    ...sourceOf(logged),
    mainOom:
      !logged.daemonRestart &&
      (logged.mainOom ||
        (normalizeBoolean(oomKilled) === true &&
          (code === 137 || code === null || code < 0) &&
          recentOomDelta(sample, finishedAt))),
  };
}

function formatKeptReason({
  exitCode,
  oomKilled,
  logTail,
  sample,
  finishedAt,
  stopRequestedAt,
}) {
  const code = describeExitCode(exitCode).code;
  const input = {
    exitCode: code,
    oomKilled: normalizeBoolean(oomKilled),
    logTail,
    exitEvidence: completionEvidence(
      logTail,
      code,
      oomKilled,
      sample,
      finishedAt
    ),
    stopRequestedAt,
    finishedAt,
  };
  const attribution = resolveExitReason(input);
  const sticky = input.oomKilled && !isOomKillOfCommand(input);
  const oomNote = sticky ? ` (${STICKY_OOM_NOTE})` : '';
  const memoryNote =
    !input.oomKilled && SELF_ABORT_EXIT_CODES.includes(code)
      ? ` (${OOM_FLAG_BLIND_NOTE})`
      : '';
  const firstOom = Number(
    String(sample || '')
      .trim()
      .split(/\s+/)[6]
  );
  const firstObserved =
    firstOom > 0 && firstOom < 8640000000000
      ? `; cgroup OOM kill first observed at ${new Date(firstOom * 1000).toISOString()}`
      : '';
  return `exitCode=${exitCode}${attribution ? ` (${attribution})` : ''} oomKilled=${oomKilled}${oomNote}${memoryNote}${firstObserved}`;
}

function buildKeptReasonCommand(executionId, attemptNumber, quotedLogPath) {
  return (
    `${shellQuote(process.execPath)} ${shellQuote(import.meta.filename)} --kept-reason ` +
    `${shellQuote(executionId || '')} ${shellQuote(attemptNumber || '')} ${quotedLogPath} ` +
    `"$${SHELL_VARS.exit}" "$${SHELL_VARS.oom}" "$${SHELL_VARS.finished}" "$${CGROUP_SHELL_VARS.sample}" 2>/dev/null`
  );
}

function printKeptReason([
  executionId,
  attemptNumber,
  logPath,
  exitCode,
  oomKilled,
  finishedAt,
  sample,
]) {
  let record;
  if (executionId && process.env.START_DISABLE_TRACKING !== 'true') {
    const folder = process.env.START_APP_FOLDER;
    const stored = new ExecutionStore(
      folder ? { appFolder: path.resolve(folder) } : {}
    ).get(executionId);
    if (
      stored &&
      (!attemptNumber || stored.attempt?.number === Number(attemptNumber))
    ) {
      record = stored;
    }
  }
  const logTail = record
    ? readAttemptLogTail(record, FATAL_MARKER_TAIL_BYTES)
    : readLogTail(logPath, FATAL_MARKER_TAIL_BYTES);
  console.log(
    formatKeptReason({
      exitCode,
      oomKilled,
      logTail,
      finishedAt,
      sample,
      stopRequestedAt: record?.options?.stopRequestedAt,
    })
  );
}

/**
 * @param {boolean|string|null|undefined} value - Raw shell-provided flag
 * @returns {boolean|null} Parsed flag, or null when it carries no information
 */
function normalizeBoolean(value) {
  if (typeof value === 'boolean') {
    return value;
  }
  if (value === 'true') {
    return true;
  }
  if (value === 'false') {
    return false;
  }
  return null;
}

/**
 * @param {string|null|undefined} value - Raw `.State.Error`
 * @returns {string|null} Error text, or null when docker reported none
 */
function normalizeContainerError(value) {
  if (typeof value !== 'string') {
    return null;
  }
  const trimmed = value.trim();
  if (trimmed === '' || trimmed === '<no value>' || trimmed === '(none)') {
    return null;
  }
  return trimmed;
}

/**
 * Reconcile an in-memory record with one the detached watcher already
 * finalized.
 *
 * A container that exits almost immediately can be finalized by the watcher
 * before the foreground `start` invocation writes its own last update. Saving
 * the stale in-memory copy would resurrect `status: executing` and throw the
 * terminal facts away, so the stored record wins and only the fields the
 * foreground process learned (its `options`, e.g. `containerId`) are merged in.
 *
 * @param {Object} store - An `ExecutionStore`
 * @param {Object} record - The in-memory record about to be saved
 * @returns {Object} The record to save
 */
function reconcileFinalizedRecord(store, record) {
  try {
    const stored = store.get(record.uuid);
    if (
      !stored ||
      stored.attempt?.number !== record.attempt?.number ||
      !['executed', 'timed_out'].includes(stored.status) ||
      !stored.endTime
    ) {
      return record;
    }
    stored.options = { ...(stored.options || {}), ...(record.options || {}) };
    if (stored.attempt) {
      stored.attempt.launchAcceptedAt = record.attempt.launchAcceptedAt;
    }
    return stored;
  } catch {
    return record;
  }
}

/**
 * Shell fragment that hands the inspected docker facts to this module.
 *
 * Runs with the same runtime that started the session, inherits
 * `START_APP_FOLDER`/`START_DISABLE_TRACKING` from the detached watcher, and is
 * suffixed with `|| true` so a finalization failure can never abort the
 * watcher's remaining cleanup work.
 *
 * @param {string} executionId - UUID of the record to finalize
 * @returns {string} POSIX shell fragment
 */
function buildDetachedFinalizeSnippet(executionId, attemptNumber = null) {
  const v = SHELL_VARS;

  return (
    `${CONTAINER_REMOVED_ENV}="$${v.removed}" START_INTERNAL_TIMED_OUT="$start_timed_out" ` +
    `${shellQuote(process.execPath)} ${shellQuote(import.meta.filename)} ` +
    `${shellQuote(executionId)} "$${v.exit}" "$${v.oom}" ` +
    `"$${v.started}" "$${v.finished}" "$${v.error}" "$${v.running}" ` +
    `"$${CGROUP_SHELL_VARS.sample}"${attemptNumber === null ? '' : ` ${shellQuote(attemptNumber)}`} >/dev/null 2>&1 || true`
  );
}

/**
 * Entry point used by the detached watcher:
 *   <runtime> detached-finalize.js <uuid> <exit> <oom> <started> <finished> <error> <running> <cgroup> [attempt]
 * with `START_INTERNAL_CONTAINER_REMOVED=true` when the watcher removed the
 * container (issue #225).
 * Always exits 0 — a bookkeeping failure must never turn into a visible error
 * in a log the user is reading for the command's own output.
 * @param {string[]} argv - Positional arguments
 * @returns {void}
 */
function main(argv) {
  if (argv[0] === '--kept-reason') {
    printKeptReason(argv.slice(1));
    return;
  }
  const [
    executionId,
    exitCode,
    oomKilled,
    startedAt,
    finishedAt,
    containerError,
    running,
    cgroupMemory,
    attemptNumber,
  ] = argv;
  if (!executionId || process.env.START_DISABLE_TRACKING === 'true') {
    return;
  }
  try {
    const store = new ExecutionStore(
      process.env.START_APP_FOLDER
        ? { appFolder: path.resolve(process.env.START_APP_FOLDER) }
        : {}
    );
    finalizeDetachedExecution({
      store,
      executionId,
      exitCode,
      oomKilled,
      startedAt,
      finishedAt,
      containerError,
      running,
      cgroupMemory,
      attemptNumber: attemptNumber || null,
      timedOut: process.env.START_INTERNAL_TIMED_OUT,
      containerRemoved: process.env[CONTAINER_REMOVED_ENV],
    });
  } catch {
    // Deliberately silent: see the exit-0 contract above.
  }
}

if (import.meta.main) {
  main(process.argv.slice(2));
}

export {
  END_TIME_SOURCE,
  WATCHER_LOST_CONTAINER,
  buildDetachedFinalizeSnippet,
  buildKeptReasonCommand,
  finalizeDetachedExecution,
  formatKeptReason,
  main,
  recordExitInput,
  reconcileFinalizedRecord,
};
