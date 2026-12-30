/**
 * Status formatter module for execution records
 *
 * Provides formatting functions for execution status output in various formats:
 * - Links Notation (links-notation): Structured link doublet format
 * - JSON: Standard JSON output
 * - Text: Human-readable text format
 */

import { setupReservation } from './docker-setup.js';
import { execSync } from 'node:child_process';
import { escapeForLinksNotation } from './output-blocks.js';
import {
  appendLinksValue,
  formatTextOptionValue,
} from './status-links-notation.js';
import { collectProcessIds } from './execution-control.js';
import { getDockerCommand } from './docker-cleanup.js';
import {
  describeExitCode,
  CGROUP_OOM_EXIT_REASON,
  invalidatedMemoryEvidence,
  isQuotedExitEvidence,
  resolveExitReason,
  resolveMemoryExhaustion,
} from './exit-reason.js';
import { FATAL_MARKER_TAIL_BYTES, readLogTail } from './isolation-log-utils.js';
import { END_TIME_SOURCE, recordExitInput } from './detached-finalize.js';
import { formatCgroupMemory } from './cgroup-memory.js';
import { addLostWatcherEvidence, fromLog } from './exit-evidence.js';
import { queueObservations } from './store-observations.js';
import { attachContainerRemoval } from './container-removal.js';
import { withDockerInspectBatch } from './docker-inspect-batch.js';
import * as pause from './execution-pause.js';
import {
  backendExitCode,
  dockerProbeSpawnOptions,
  inspectDockerState,
  isDetachedDockerRecord,
  readDockerState,
  resolveOomObservation,
} from './status-probe.js';
import { hasActiveLaunch } from './launch-owner.js';
import { readState } from './cpu-penalty-monitor.js';
import {
  readAttemptActivity,
  readAttemptLogTail,
  enrichAttemptHistory,
} from './execution-attempt.js';
import { identityTextLines, attachIdentity } from './execution-chain.js';

/** How the status probes run docker. */
function dockerProbe() {
  return {
    dockerCommand: getDockerCommand(),
    spawnOptions: dockerProbeSpawnOptions(),
  };
}

/**
 * Check if a detached isolation session is still running
 * @param {Object} record - Execution record
 * @returns {boolean|null} true if running, false if not, null if unable to determine
 */
function isDetachedSessionAlive(record) {
  const opts = record.options || {};
  const sessionName = opts.sessionName;
  const isolationMode = opts.isolationMode;
  const isolated = opts.isolated;

  if (!sessionName || isolationMode !== 'detached') {
    return null;
  }

  try {
    switch (isolated) {
      case 'screen': {
        const output = execSync('screen -ls', {
          encoding: 'utf8',
          stdio: ['pipe', 'pipe', 'pipe'],
        });
        return output.includes(sessionName);
      }
      case 'tmux': {
        execSync(`tmux has-session -t ${sessionName}`, {
          stdio: ['pipe', 'pipe', 'pipe'],
        });
        return true;
      }
      case 'docker': {
        // A failed inspect means the container is not visible yet (still being
        // created on a slow DinD host) or already removed — not "stopped".
        // Return null (unknown) so the session is not falsely marked finished.
        const state = inspectDockerState(sessionName);
        return state === null ? null : state.running;
      }
      case 'ssh': {
        if (opts.timeoutMs) {
          // The timed worker owns completion after the launch process exits.
          return null;
        }
        // For SSH, check if the PID is still running on remote would require
        // re-connecting. Fall back to checking the local wrapper PID.
        if (record.pid) {
          try {
            process.kill(record.pid, 0);
            return true;
          } catch {
            return false;
          }
        }
        return null;
      }
      default:
        return null;
    }
  } catch {
    // Command failed - session is likely not running
    return false;
  }
}

/**
 * The three-line terminal footer that `start` itself writes (see
 * `createLogFooter()` and `createShellLogFooterSnippet()`):
 *
 *   ==================================================
 *   Finished: 2026-07-30 23:36:20.295
 *   Exit Code: 0
 *
 * The whole block is anchored at line starts so that a bare `Exit Code: N`
 * substring emitted by the wrapped command (inside a JSON payload, a quoted
 * log excerpt, an `rg` dump, ...) can no longer be mistaken for the footer
 * `start` appends itself (issue #150).
 */
const LOG_FOOTER_PATTERN =
  /^={10,}[ \t]*\r?\n^Finished:[ \t]*([^\r\n]*)\r?\n^Exit Code:[ \t]*(-?\d+)[ \t]*(?![^\r\n])/gm;

/**
 * Parse the `Finished:` line of the footer into an ISO timestamp.
 *
 * `start` writes it as `YYYY-MM-DD HH:MM:SS[.mmm]` in UTC (both from JS and
 * from the shell snippet). Anything else — a truncated log, a test fixture, a
 * future format — yields null so the caller falls back instead of inventing a
 * timestamp out of an unparseable string.
 *
 * @param {string|null|undefined} value - Raw text after `Finished:`
 * @returns {string|null} ISO timestamp, or null
 */
function parseFooterTimestamp(value) {
  if (typeof value !== 'string') {
    return null;
  }
  const trimmed = value.trim();
  if (!/^\d{4}-\d{2}-\d{2}[ T]\d{2}:\d{2}:\d{2}(\.\d+)?Z?$/.test(trimmed)) {
    return null;
  }
  const parsed = Date.parse(`${trimmed.replace(' ', 'T').replace(/Z$/, '')}Z`);
  return Number.isFinite(parsed) ? new Date(parsed).toISOString() : null;
}

/**
 * Read the terminal footer written at the very end of a log.
 * @param {string|null} tail - Tail of the execution log
 * @returns {{exitCode: number|null, finishedAt: string|null}} Footer facts
 */
function parseFooterFromTail(tail) {
  if (tail === null || tail === undefined) {
    return { exitCode: null, finishedAt: null };
  }
  const matches = [...tail.matchAll(LOG_FOOTER_PATTERN)];
  if (matches.length === 0) {
    return { exitCode: null, finishedAt: null };
  }
  const last = matches[matches.length - 1];
  return {
    exitCode: parseInt(last[2], 10),
    finishedAt: parseFooterTimestamp(last[1]),
  };
}

/**
 * Read the terminal exit code from the anchored footer at the end of a log.
 * Returns null when the log has no footer yet (command still running, or the
 * host-side watcher has not appended it yet) — never a number parsed out of the
 * command's own output.
 * @param {string} logPath - Path to the log file
 * @returns {number|null}
 */
function parseExitCodeFromTail(tail) {
  if (tail === null || tail === undefined) {
    return null;
  }
  return parseFooterFromTail(tail).exitCode;
}

function readExitCodeFromLog(logPath) {
  if (!logPath) {
    return null;
  }
  return parseExitCodeFromTail(readLogTail(logPath));
}

/**
 * Resolve the live status of a detached execution.
 * If a record shows "executing" but the detached session has actually ended,
 * returns an updated copy with status "executed". If it shows "executed" but
 * the session is still running, returns a copy with status "executing".
 * @param {Object} record - Execution record
 * @param {string|null} logTail - Tail of the execution log (already read once)
 * @returns {Object} Possibly updated execution record
 */
/**
 * Decide the moment a finished execution ended, and say where that moment came
 * from (issue #170.2).
 *
 * Precedence: the container's own `State.FinishedAt`, then the `Finished:` line
 * of the footer `start` wrote itself, and only then the time the end was
 * observed — which is explicitly marked as such, so a consumer can tell a real
 * finish time from a query-time observation.
 *
 * @param {Object} enriched - Record copy being enriched (mutated)
 * @param {Object|null} dockerState - Inspected docker state, when available
 * @param {string|null} footerFinishedAt - Footer timestamp, when parseable
 * @returns {void}
 */
function applyEndTime(enriched, dockerState, footerFinishedAt) {
  if (dockerState?.startedAt) {
    enriched.containerStartedAt = dockerState.startedAt;
  }
  if (enriched.endTime) {
    return;
  }
  const dockerFinishedAt = dockerState ? dockerState.finishedAt : null;
  if (dockerFinishedAt) {
    enriched.endTime = new Date(dockerFinishedAt).toISOString();
    enriched.endTimeSource = END_TIME_SOURCE.DOCKER_FINISHED_AT;
    return;
  }
  if (footerFinishedAt) {
    enriched.endTime = footerFinishedAt;
    enriched.endTimeSource = END_TIME_SOURCE.LOG_FOOTER;
    return;
  }
  enriched.endTime = new Date().toISOString();
  enriched.endTimeSource = END_TIME_SOURCE.OBSERVED_AT;
  enriched.observedAt = enriched.endTime;
}

function probeDetachedSession(record, probe) {
  const dockerState = isDetachedDockerRecord(record)
    ? readDockerState(record, probe)
    : null;
  if (
    record.options?.launchPending &&
    (isDetachedDockerRecord(record) ? !dockerState : hasActiveLaunch(record))
  ) {
    return null;
  }
  const alive = isDetachedDockerRecord(record)
    ? dockerState === null
      ? null
      : dockerState.running
    : isDetachedSessionAlive(record);
  return { alive, dockerState };
}

function resolveDetachedStatus(record, logTail, probe = null) {
  return resolveSessionStatus(
    record,
    logTail,
    probeDetachedSession(record, probe)
  );
}

function resolveSessionStatus(record, logTail, session) {
  if (!session) {
    return record;
  }
  const { alive, dockerState } = session;
  const footer = parseFooterFromTail(logTail);
  const footerExit = footer.exitCode;

  // `oomKilled` is exposed alongside the status, but never decides it (#151).
  const oomKilled = resolveOomObservation(record, dockerState);

  // Create a shallow copy to avoid mutating the original
  const cloneRecord = () => {
    const enriched = Object.create(Object.getPrototypeOf(record));
    Object.assign(enriched, record);
    if (oomKilled !== undefined) {
      enriched.oomKilled = oomKilled;
    }
    return enriched;
  };

  if (alive === null) {
    // Liveness is unknown: the backend could not be probed (e.g. a detached
    // docker container that is not visible yet on a slow Docker-in-Docker host,
    // or one that has already been removed). Honor a terminal `Exit Code:`
    // footer if the command wrote one; otherwise leave the record untouched
    // (still executing) rather than fabricating a `-1` terminal result that
    // orchestrators misread as a finished/failed run (issue #136).
    const isDetached =
      record.options && record.options.isolationMode === 'detached';
    if (isDetached && record.status === 'executing') {
      if (footerExit !== null) {
        const enriched = cloneRecord();
        enriched.status = 'executed';
        enriched.exitCode = footerExit;
        applyEndTime(enriched, dockerState, footer.finishedAt);
        return enriched;
      }
      if (oomKilled === true) {
        // The container is gone and wrote no footer, so the OOM observation is
        // the only evidence left: report the session as finished with the
        // conventional SIGKILL code (issue #148). While the container is still
        // inspectable this branch is never taken — a live container keeps the
        // session `executing` no matter what the cgroup flag says (issue #151).
        const enriched = cloneRecord();
        enriched.status = 'executed';
        enriched.exitCode = 137;
        applyEndTime(enriched, dockerState, footer.finishedAt);
        return enriched;
      }
    }
    return oomKilled !== undefined ? cloneRecord() : record;
  }

  const enriched = cloneRecord();

  if (alive && enriched.status === 'executed') {
    // A live `screen -ls` (or `tmux`/`docker`) session does NOT mean the command
    // is still running: a lingering shell can outlive a killed command (e.g. the
    // OOM killer sends SIGKILL, exit 137, but the login shell stays up for a
    // window after `start` already wrote the terminal footer). The footer/recorded
    // exit code is authoritative. Only flip back to 'executing' when there is NO
    // recorded terminal exit code AND no `Exit Code:` footer in the log.
    const hasRecordedExit =
      enriched.exitCode !== null && enriched.exitCode !== undefined;
    if (!hasRecordedExit && footerExit === null) {
      // Session still running and no terminal record - correct it
      enriched.status = 'executing';
      enriched.exitCode = null;
      enriched.endTime = null;
    }
    // Otherwise keep the recorded/footer exit code - the command has finished.
  } else if (!alive && enriched.status === 'executing') {
    // Session ended but record says executing - correct it. Resolve a real exit
    // code: prefer the backend's own record (e.g. `docker inspect
    // .State.ExitCode`, which is authoritative and cannot be spoofed by command
    // output — issue #150), then the anchored log footer, then `137` when the
    // only evidence left is the OOM observation, and only fall back to the `-1`
    // sentinel as a last resort when no real code can be obtained (issues #136,
    // #151).
    enriched.status = 'executed';
    if (record.options?.launchPending && dockerState) {
      enriched.options = {
        ...record.options,
        containerId: dockerState.containerId,
        launchPending: false,
      };
    }
    if (enriched.exitCode === null || enriched.exitCode === undefined) {
      enriched.exitCode =
        backendExitCode(dockerState) ??
        footerExit ??
        (oomKilled === true ? 137 : -1);
    }
    applyEndTime(enriched, dockerState, footer.finishedAt);
    addLostWatcherEvidence(enriched, record, dockerState, logTail);
  }

  return enriched;
}

/**
 * Attach an `exitReason` hint to a finished record.
 *
 * The hint explains an otherwise opaque exit code (`139` with `oomKilled
 * false` is the motivating case from issue #162) and is derived from the same
 * log tail the footer scan already reads. It is purely additive: `status`,
 * `exitCode` and `oomKilled` are never changed by it.
 *
 * @param {Object} record - Execution record
 * @param {string|null} logTail - Tail of the execution log
 * @returns {Object} Record, or a copy carrying `exitReason`
 */
function attachExitReason(record, logTail) {
  if (!record || !['executed', 'timed_out'].includes(record.status)) {
    return record;
  }

  const exitReason = resolveExitReason(recordExitInput(record, logTail));

  if (!exitReason) {
    // A record finalized before #180 may carry the cgroup OOM reason for an
    // ordinary exit (the sticky flag was blamed for exit 0/1): drop it.
    if (
      record.exitReason === CGROUP_OOM_EXIT_REASON ||
      isQuotedExitEvidence(record.exitReason, logTail)
    ) {
      const cleared = Object.create(Object.getPrototypeOf(record));
      Object.assign(cleared, record);
      cleared.exitReason = undefined;
      return cleared;
    }
    return record;
  }

  const enriched = Object.create(Object.getPrototypeOf(record));
  Object.assign(enriched, record);
  enriched.exitReason = exitReason;
  return enriched;
}

/**
 * Attach the memory-exhaustion observation to a finished record (issue #165).
 *
 * A runtime that aborts on its own heap limit (`FATAL ERROR: Reached heap limit
 * ...`) never trips a container signal, so `oomKilled false` next to `exitCode
 * 139` is a false negative for "out of memory" every single time. The evidence
 * is in the log tail this scan already holds, so it is surfaced explicitly
 * instead of leaving every consumer to re-derive it.
 *
 * Like `exitReason`, this is purely additive: `status`, `exitCode` and
 * `oomKilled` are never changed by it.
 *
 * @param {Object} record - Execution record
 * @param {string|null} logTail - Tail of the execution log
 * @returns {Object} Record, or a copy carrying the memory fields
 */
function attachMemoryExhaustion(record, logTail) {
  if (!record || !['executed', 'timed_out'].includes(record.status)) {
    return record;
  }

  const input = recordExitInput(record, logTail);
  const memory = resolveMemoryExhaustion(input);

  if (!memory) {
    if (invalidatedMemoryEvidence(record, input)) {
      const cleared = Object.assign(
        Object.create(Object.getPrototypeOf(record)),
        record
      );
      delete cleared.memoryExhausted;
      delete cleared.memoryExhaustedReason;
      return cleared;
    }
    return record;
  }

  const enriched = Object.create(Object.getPrototypeOf(record));
  Object.assign(enriched, record);
  enriched.memoryExhausted = memory.memoryExhausted;
  enriched.memoryExhaustedReason = memory.memoryExhaustedReason;
  return enriched;
}

// A final cgroup sample can miss the exit-time delta. Reconcile only the
// displayed attempt, leaving the watcher's original evidence in the store.
function reconcileExitEvidence(record, logTail) {
  const { oomKills, limitBytes, peakBytes } = record.cgroupMemory || {};
  const stored = record.options?.exitEvidence;
  if (
    !['executed', 'timed_out'].includes(record.status) ||
    record.exitCode !== 137 ||
    record.oomKilled !== true ||
    !Number.isSafeInteger(oomKills) ||
    oomKills <= 0 ||
    stored?.daemonRestart ||
    stored?.mainOom
  ) {
    return record;
  }
  const logged = fromLog(logTail);
  if (
    !logged.daemonRestart &&
    (record.options?.stopRequestedAt ||
      (limitBytes > 0 && peakBytes > 0 && peakBytes < limitBytes))
  ) {
    return record;
  }
  const exitEvidence = logged.daemonRestart
    ? { ...stored, ...logged }
    : { ...logged, ...stored, mainOom: true };
  return Object.assign(Object.create(Object.getPrototypeOf(record)), record, {
    options: { ...record.options, exitEvidence },
  });
}

function attachExitDiagnostics(record, logTail) {
  const reconciled = reconcileExitEvidence(record, logTail);
  return attachMemoryExhaustion(attachExitReason(reconciled, logTail), logTail);
}

/**
 * Enrich execution record with live session status and exit diagnostics.
 *
 * The tail is read once, with the wider fatal-marker window: a dying runtime
 * prints a native stack trace *after* its `FATAL ERROR` line, which can push
 * the marker out of the narrower footer window (issue #165).
 *
 * @param {Object} record - Execution record
 * @returns {Object} Possibly updated execution record
 */
function enrichDetachedStatus(record) {
  if (!record) {
    return record;
  }
  const cpuPenalty = readState(record);
  if (cpuPenalty) {
    record = Object.assign(
      Object.create(Object.getPrototypeOf(record)),
      record
    );
    record.cpuPenalty = cpuPenalty;
  }

  // A session can write its footer and disappear during the liveness probe.
  const probe = dockerProbe();
  const session = probeDetachedSession(record, probe);
  const logTail = readAttemptLogTail(record, FATAL_MARKER_TAIL_BYTES);
  if (!session && isDetachedDockerRecord(record)) {
    return readAttemptActivity(
      Object.assign(Object.create(Object.getPrototypeOf(record)), record)
    );
  }
  const resolved = pause.attachPauseState(
    attachContainerRemoval(
      resolveSessionStatus(record, logTail, session),
      probe
    ),
    probe
  );
  const enriched = attachExitDiagnostics(resolved, logTail);
  const copy = Object.assign(
    Object.create(Object.getPrototypeOf(enriched)),
    enriched
  );
  if (record.attemptHistory) {
    copy.attemptHistory = enrichAttemptHistory(
      record,
      attachExitDiagnostics,
      FATAL_MARKER_TAIL_BYTES
    );
  }
  return readAttemptActivity(copy);
}

/**
 * Wrap a record so its serialized form includes a `currentTime` field when
 * the status is "executing". This reflects the moment `--status` was invoked,
 * making it easy to compute how long a command has been running.
 * The original record is not mutated.
 * @param {Object} record - Execution record
 * @returns {Object} Record-like object with `toObject()` augmented when executing
 */
function attachCurrentTime(record) {
  if (!record || record.status !== 'executing') {
    return record;
  }

  const currentTime = new Date().toISOString();
  const wrapped = Object.create(Object.getPrototypeOf(record));
  Object.assign(wrapped, record);
  wrapped.currentTime = currentTime;
  wrapped.toObject = function () {
    const base =
      typeof record.toObject === 'function'
        ? record.toObject.call(this)
        : { ...this };
    // Insert currentTime right after startTime for readability
    const ordered = {};
    for (const [key, value] of Object.entries(base)) {
      ordered[key] = value;
      if (key === 'startTime') {
        ordered.currentTime = currentTime;
      }
    }
    if (!('currentTime' in ordered)) {
      ordered.currentTime = currentTime;
    }
    return ordered;
  };

  return wrapped;
}

/**
 * Wrap a record so its serialized form includes best-effort process IDs.
 * The original record is not mutated.
 * @param {Object} record - Execution record
 * @returns {Object} Record-like object with processIds in toObject()
 */
function attachProcessIds(record) {
  if (record.options?.launchPending && isDetachedDockerRecord(record)) {
    return record;
  }
  const processIds = collectProcessIds(record);
  if (!processIds) {
    return record;
  }

  const wrapped = Object.create(Object.getPrototypeOf(record));
  Object.assign(wrapped, record);
  wrapped.processIds = processIds;

  const sourceToObject =
    typeof record.toObject === 'function'
      ? () => record.toObject()
      : () => ({ ...record });

  wrapped.toObject = function () {
    const base = sourceToObject();
    const ordered = {};
    let inserted = false;
    for (const [key, value] of Object.entries(base)) {
      ordered[key] = value;
      if (key === 'pid') {
        ordered.processIds = processIds;
        inserted = true;
      }
    }
    if (!inserted) {
      ordered.processIds = processIds;
    }
    return ordered;
  };

  return wrapped;
}

/**
 * Format execution record as Links Notation (indented style)
 * Uses nested Links notation for object values (like options) instead of JSON
 *
 * @param {Object} record - The execution record with toObject() method
 * @returns {string} Links Notation formatted string in indented style
 *
 * Output format:
 * <uuid>
 *   <key> "<value>"
 *   options
 *     <nested_key> <nested_value>
 *   ...
 */
function formatRecordAsLinksNotation(record) {
  const obj = record.toObject();
  const lines = [record.uuid];

  for (const [key, value] of Object.entries(obj)) {
    if (value !== null && value !== undefined) {
      if (key === 'options' && typeof value === 'object') {
        // Nested option values (launchOwner, exitEvidence, resolvedLimits…)
        // are rendered as nested Links notation, never "[object Object]"
        // (issue #226).
        const optionEntries = Object.entries(value).filter(
          ([, v]) => v !== null && v !== undefined
        );
        if (optionEntries.length > 0) {
          lines.push('  options');
          for (const [optKey, optValue] of optionEntries) {
            appendLinksValue(lines, optKey, optValue, 4);
          }
        }
      } else if (typeof value === 'object') {
        // Other objects use the same nested layout as the Rust formatter.
        appendLinksValue(lines, key, value, 2);
      } else {
        const formattedValue = escapeForLinksNotation(value);
        lines.push(`  ${key} ${formattedValue}`);
      }
    }
  }

  return lines.join('\n');
}

/**
 * Format execution record as human-readable text
 * @param {Object} record - The execution record with toObject() method
 * @returns {string} Human-readable text
 */
function formatRecordAsText(record) {
  const obj = record.toObject();
  const lines = [
    `Execution Status`,
    `${'='.repeat(50)}`,
    `UUID:              ${obj.uuid}`,
    `Status:            ${obj.status}`,
    `Command:           ${obj.command}`,
    ...identityTextLines(obj),
    `Exit Code:         ${obj.exitCode !== null ? describeExitCode(obj.exitCode).text : 'N/A'}`,
    ...(obj.oomKilled !== undefined
      ? [`OOM Killed:        ${obj.oomKilled}`]
      : []),
    ...(obj.exitReason !== undefined
      ? [`Exit Reason:       ${obj.exitReason}`]
      : []),
    ...(obj.memoryExhausted !== undefined
      ? [`Memory Exhausted:  ${obj.memoryExhausted}`]
      : []),
    ...(obj.memoryExhaustedReason !== undefined
      ? [`Memory Evidence:   ${obj.memoryExhaustedReason}`]
      : []),
    // cgroup v2 counters the detached watcher sampled (issue #182).
    ...(formatCgroupMemory(obj.cgroupMemory)
      ? [`Cgroup Memory:     ${formatCgroupMemory(obj.cgroupMemory)}`]
      : []),
    ...(obj.cpuPenalty
      ? [`CPU Penalty:       ${JSON.stringify(obj.cpuPenalty)}`]
      : []),
    `PID:               ${obj.pid !== null ? obj.pid : 'N/A'}`,
    `Working Directory: ${obj.workingDirectory}`,
    `Shell:             ${obj.shell}`,
    `Platform:          ${obj.platform}`,
    `Start Time:        ${obj.startTime}`,
  ];
  if (obj.currentTime) {
    lines.push(`Current Time:      ${obj.currentTime}`);
  }
  lines.push(`End Time:          ${obj.endTime || 'N/A'}`);
  if (obj.endTimeSource) {
    // Where `End Time` came from: a real finish time, or merely when `start`
    // noticed the execution was over (issue #170.2).
    lines.push(`End Time Source:   ${obj.endTimeSource}`);
  }
  if (obj.containerStartedAt) {
    lines.push(`Container Started: ${obj.containerStartedAt}`);
  }
  if (obj.staleDetectedAt) {
    lines.push(`Stale Detected At: ${obj.staleDetectedAt}`);
  }
  lines.push(...pause.pauseTextLines(obj));
  if (obj.containerState) {
    // The container no longer exists; `containerId` is history (issue #225).
    lines.push(`Container State:   ${obj.containerState}`);
    lines.push(`Container Removed: ${obj.containerRemovedObservedAt || 'N/A'}`);
  }
  lines.push(`Log Path:          ${obj.logPath}`);
  if (obj.attempt) {
    lines.push(
      `Attempt:           ${obj.attempt.number}`,
      `Attempt Started:   ${obj.attempt.startedAt}`,
      `Attempt Log Offset: ${obj.attempt.logOffset ?? 'N/A'}`,
      `Launch Accepted:   ${obj.attempt.launchAcceptedAt || 'N/A'}`,
      `Watcher Attached:  ${obj.attempt.watcherAttachedAt || 'N/A'}`,
      `Last Output:       ${obj.attempt.lastOutputAt || 'N/A'}`
    );
  }

  // Format options as nested list instead of JSON
  const optionEntries = Object.entries(obj.options || {}).filter(
    ([, v]) => v !== null && v !== undefined
  );
  if (optionEntries.length > 0) {
    lines.push(`Options:`);
    for (const [key, value] of optionEntries) {
      lines.push(`  ${key}: ${formatTextOptionValue(value)}`);
    }
  }

  return lines.join('\n');
}

/**
 * Format execution record based on format type
 * @param {Object} record - The execution record
 * @param {string} format - Output format (links-notation, json, text)
 * @returns {string} Formatted output string
 */
function formatRecord(record, format) {
  switch (format) {
    case 'links-notation':
      return formatRecordAsLinksNotation(record);
    case 'json':
      return JSON.stringify(record.toObject(), null, 2);
    case 'text':
      return formatRecordAsText(record);
    default:
      throw new Error(`Unknown output format: ${format}`);
  }
}

function sortRecordsByStartTimeDesc(records) {
  return [...records].sort(
    (a, b) => new Date(b.startTime).getTime() - new Date(a.startTime).getTime()
  );
}

function indentBlock(block, spaces) {
  const prefix = ' '.repeat(spaces);
  return block
    .split('\n')
    .map((line) => `${prefix}${line}`)
    .join('\n');
}

function prepareRecordForList(record) {
  return attachCurrentTime(attachProcessIds(enrichDetachedStatus(record)));
}

/**
 * Format execution records as a Links Notation list.
 * @param {Object[]} records - Execution records
 * @returns {string} Links Notation formatted list
 */
function formatRecordListAsLinksNotation(records) {
  const lines = ['executions', `  count ${records.length}`];

  if (records.length === 0) {
    lines.push('  records ()');
    return lines.join('\n');
  }

  lines.push('  records');
  for (const record of records) {
    lines.push(indentBlock(formatRecordAsLinksNotation(record), 4));
  }

  return lines.join('\n');
}

/**
 * Format execution records as human-readable text.
 * @param {Object[]} records - Execution records
 * @returns {string} Human-readable list
 */
function formatRecordListAsText(records) {
  const lines = ['Executions', `${'='.repeat(50)}`, `Count: ${records.length}`];

  for (const record of records) {
    lines.push('', formatRecordAsText(record));
  }

  return lines.join('\n');
}

/**
 * Format execution records based on format type.
 * @param {Object[]} records - Execution records
 * @param {string} format - Output format (links-notation, json, text)
 * @returns {string} Formatted output string
 */
function formatRecordList(records, format) {
  switch (format) {
    case 'links-notation':
      return formatRecordListAsLinksNotation(records);
    case 'json':
      return JSON.stringify(
        {
          count: records.length,
          executions: records.map((record) => record.toObject()),
        },
        null,
        2
      );
    case 'text':
      return formatRecordListAsText(records);
    default:
      throw new Error(`Unknown output format: ${format}`);
  }
}

/**
 * Handle status query and output the result
 * @param {Object} store - ExecutionStore instance
 * @param {string} uuid - UUID of the execution to query
 * @param {string|null} outputFormat - Output format (links-notation, json, text)
 * @returns {{success: boolean, output?: string, error?: string}}
 */
function queryStatus(store, identifier, outputFormat) {
  if (!store) {
    return { success: false, error: 'Execution tracking is disabled.' };
  }
  const record = store.get(identifier);
  if (!record) {
    return {
      success: false,
      error: `No execution found with UUID or session name: ${identifier}`,
    };
  }
  try {
    // Enrich detached execution status with live session check; its docker
    // probes are answered by one inspect (issue #243).
    const withProcessIds = withDockerInspectBatch(
      [record],
      dockerProbe(),
      () => {
        const enrichedRecord = enrichDetachedStatus(
          setupReservation(store, record)
        );
        queueObservations(store, [record], [enrichedRecord]);
        return attachProcessIds(enrichedRecord);
      }
    );
    // Attach currentTime so callers can see how long an executing command has been running
    const withCurrentTime = attachIdentity(
      attachCurrentTime(withProcessIds),
      store
    );
    return {
      success: true,
      output: formatRecord(withCurrentTime, outputFormat || 'links-notation'),
    };
  } catch (err) {
    return { success: false, error: err.message };
  }
}

/**
 * Handle execution list query and output the result
 * @param {Object} store - ExecutionStore instance
 * @param {string|null} outputFormat - Output format (links-notation, json, text)
 * @param {Object} [options] - List options
 * @param {boolean} [options.running] - Only list executions that are still running
 * @returns {{success: boolean, output?: string, error?: string}}
 */
function listExecutions(store, outputFormat, options = {}) {
  if (!store) {
    return { success: false, error: 'Execution tracking is disabled.' };
  }

  try {
    const all = store.getAll();
    // One docker inspect for every listed container (issue #243).
    const prepared = withDockerInspectBatch(all, dockerProbe(), () =>
      all.map((record) => prepareRecordForList(setupReservation(store, record)))
    );
    queueObservations(store, all, prepared);
    const enriched = sortRecordsByStartTimeDesc(prepared);
    // --running reports the reconciled status, not the stored one: a record
    // whose session already died is listed as executed even if the store still
    // says "executing" (issue #162).
    const records = options.running
      ? enriched.filter((record) => record.status === 'executing')
      : enriched;
    return {
      success: true,
      output: formatRecordList(records, outputFormat || 'links-notation'),
    };
  } catch (err) {
    return { success: false, error: err.message };
  }
}

export {
  formatRecordAsLinksNotation,
  formatRecordAsText,
  formatRecord,
  formatRecordListAsLinksNotation,
  formatRecordListAsText,
  formatRecordList,
  queryStatus,
  listExecutions,
  isDetachedSessionAlive,
  enrichDetachedStatus,
  parseFooterFromTail,
  parseFooterTimestamp,
  readExitCodeFromLog,
  readLogTail,
  attachExitReason,
  attachMemoryExhaustion,
  resolveDetachedStatus,
  attachCurrentTime,
  attachProcessIds,
};
