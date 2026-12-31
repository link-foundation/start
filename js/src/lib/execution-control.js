/**
 * Detached execution control helpers.
 *
 * Maps start-command execution records back to their native isolation backend
 * controls so `--stop` and `--terminate` can target the stored session name.
 */

import { spawnSync } from 'node:child_process';
import {
  escapeForLinksNotation,
  formatAsNestedLinksNotation,
} from './output-blocks.js';
import { getDockerCommand, getDockerSpawnOptions } from './docker-cleanup.js';
import { prefetchedInspect } from './docker-inspect-batch.js';
import { resolveStopTimeout } from './docker-stop-timeout.js';
import { clearPauseAfterControl } from './execution-pause.js';

const ControlAction = {
  STOP: 'stop',
  TERMINATE: 'terminate',
};

function runCommand(command, args, extra = {}) {
  const options = {
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
    ...(extra.killSignal ? { killSignal: extra.killSignal } : {}),
    ...(extra.timeout ? { timeout: extra.timeout } : {}),
  };
  const result = spawnSync(
    command,
    args,
    command === getDockerCommand() ? getDockerSpawnOptions(options) : options
  );

  return {
    success: !result.error && result.status === 0,
    stdout: result.stdout || '',
    stderr: result.stderr || '',
    status: result.status,
    errorCode: result.error?.code,
    error: result.error ? result.error.message : null,
  };
}

function parsePid(value) {
  const pid = Number.parseInt(String(value).trim(), 10);
  return Number.isFinite(pid) && pid > 0 ? pid : null;
}

function parsePids(output) {
  return output
    .split(/\s+/)
    .map(parsePid)
    .filter((pid) => pid !== null);
}

function parseScreenPid(screenListOutput, sessionName) {
  for (const line of screenListOutput.split('\n')) {
    const firstColumn = line.trim().split(/\s+/)[0] || '';
    const match = firstColumn.match(/^(\d+)\.(.+)$/);
    if (match && match[2] === sessionName) {
      return parsePid(match[1]);
    }
  }
  return null;
}

function collectDescendantPids(rootPid, runner = runCommand) {
  const descendants = [];
  const seen = new Set([rootPid]);
  const queue = [rootPid];

  while (queue.length > 0) {
    const parentPid = queue.shift();
    const result = runner('pgrep', ['-P', String(parentPid)]);
    if (!result.success && !result.stdout) {
      continue;
    }

    for (const childPid of parsePids(result.stdout)) {
      if (seen.has(childPid)) {
        continue;
      }
      seen.add(childPid);
      descendants.push(childPid);
      queue.push(childPid);
    }
  }

  return descendants;
}

function addIfPresent(target, key, value) {
  if (value !== null && value !== undefined) {
    if (!Array.isArray(value) || value.length > 0) {
      target[key] = value;
    }
  }
}

function collectProcessIds(record, runner = runCommand) {
  if (!record) {
    return null;
  }

  const processIds = {};
  const opts = record.options || {};
  const sessionName = opts.sessionName;
  const isolated = opts.isolated;

  addIfPresent(processIds, 'wrapperPid', record.pid);

  if (!sessionName || !isolated) {
    return Object.keys(processIds).length > 0 ? processIds : null;
  }

  if (isolated === 'screen') {
    const result = runner('screen', ['-ls']);
    const output = `${result.stdout || ''}${result.stderr || ''}`;
    const screenPid = parseScreenPid(output, sessionName);
    addIfPresent(processIds, 'screenPid', screenPid);
    if (screenPid) {
      addIfPresent(
        processIds,
        'commandPids',
        collectDescendantPids(screenPid, runner)
      );
    }
  } else if (isolated === 'tmux') {
    const tmuxPidResult = runner('tmux', [
      'display-message',
      '-p',
      '-t',
      sessionName,
      '#{pid}',
    ]);
    addIfPresent(processIds, 'tmuxPid', parsePid(tmuxPidResult.stdout));

    const panePidResult = runner('tmux', [
      'list-panes',
      '-t',
      sessionName,
      '-F',
      '#{pane_pid}',
    ]);
    const panePids = parsePids(panePidResult.stdout);
    addIfPresent(processIds, 'panePids', panePids);

    const commandPids = [
      ...new Set(
        panePids.flatMap((panePid) => collectDescendantPids(panePid, runner))
      ),
    ];
    addIfPresent(processIds, 'commandPids', commandPids);
  } else if (isolated === 'docker' && record.containerState === 'removed') {
    // The container is gone, so there is nothing to ask Docker (#243).
    addIfPresent(processIds, 'containerId', opts.containerId);
  } else if (isolated === 'docker') {
    addIfPresent(processIds, 'containerId', opts.containerId);
    const format = '{{.Id}} {{.State.Pid}}';
    const result =
      prefetchedInspect(format, sessionName) ||
      runner(getDockerCommand(), ['inspect', '-f', format, sessionName]);
    if (result.success && result.stdout.trim()) {
      const [containerId, pidValue] = result.stdout.trim().split(/\s+/);
      addIfPresent(processIds, 'containerId', containerId);
      addIfPresent(processIds, 'containerPid', parsePid(pidValue));
    }
  } else if (isolated === 'ssh') {
    addIfPresent(processIds, 'remotePid', opts.remotePid);
  }

  return Object.keys(processIds).length > 0 ? processIds : null;
}

/**
 * `docker stop` for a detached container, with the grace period before
 * SIGKILL spelled out in the message (issue #265).
 * @param {object} record - Execution record
 * @param {object} controlOptions - {stopTimeout, env}
 * @returns {object} Control command, or {error}
 */
function getDockerStopCommand(record, controlOptions) {
  const sessionName = record.options.sessionName;
  let timeout;
  try {
    timeout = resolveStopTimeout(
      record,
      controlOptions.stopTimeout ?? null,
      controlOptions.env || process.env
    );
  } catch (error) {
    return { error: error.message };
  }
  const grace = `SIGTERM, SIGKILL after ${timeout.seconds}s`;
  return {
    command: 'docker',
    args: timeout.explicit
      ? ['stop', '-t', String(timeout.seconds), sessionName]
      : ['stop', sessionName],
    method: 'DOCKER_STOP',
    stopTimeout: timeout.seconds,
    message: `Requested graceful stop for detached docker container: ${sessionName} (${grace})`,
  };
}

/**
 * Build the native command for a control action.
 * @param {object} record - Execution record
 * @param {string} action - ControlAction
 * @param {object} [controlOptions] - {stopTimeout, env}: `--stop-timeout`
 *   and the environment, for docker stops (issue #265)
 * @returns {object} {command, args, method, message[, stopTimeout]} or {error}
 */
function getControlCommand(record, action, controlOptions = {}) {
  const opts = record.options || {};
  const backend = opts.isolated;
  const sessionName = opts.sessionName;

  if (!sessionName) {
    return {
      error: 'Execution record does not contain an isolation session name.',
    };
  }

  if (opts.isolationMode !== 'detached') {
    return {
      error: 'Only detached isolated executions can be stopped or terminated.',
    };
  }

  const requestedTimeout = controlOptions.stopTimeout ?? null;
  if (requestedTimeout !== null && backend !== 'docker') {
    return {
      error: `--stop-timeout is only supported for detached docker executions, not ${backend || 'unknown'}.`,
    };
  }

  if (action === ControlAction.STOP) {
    switch (backend) {
      case 'screen':
        return {
          command: 'screen',
          args: ['-S', sessionName, '-X', 'stuff', '\x03'],
          method: 'CTRL_C',
          message: `Sent CTRL+C to detached screen session: ${sessionName}`,
        };
      case 'tmux':
        return {
          command: 'tmux',
          args: ['send-keys', '-t', sessionName, 'C-c'],
          method: 'CTRL_C',
          message: `Sent CTRL+C to detached tmux session: ${sessionName}`,
        };
      case 'docker':
        return getDockerStopCommand(record, controlOptions);
      default:
        return {
          error: `Stopping detached ${backend || 'unknown'} executions is not supported.`,
        };
    }
  }

  if (action === ControlAction.TERMINATE) {
    switch (backend) {
      case 'screen':
        return {
          command: 'screen',
          args: ['-S', sessionName, '-X', 'quit'],
          method: 'SCREEN_QUIT',
          message: `Terminated detached screen session: ${sessionName}`,
        };
      case 'tmux':
        return {
          command: 'tmux',
          args: ['kill-session', '-t', sessionName],
          method: 'KILL_SESSION',
          message: `Terminated detached tmux session: ${sessionName}`,
        };
      case 'docker':
        return {
          command: 'docker',
          args: ['kill', sessionName],
          method: 'SIGKILL',
          message: `Terminated detached docker container: ${sessionName}`,
        };
      default:
        return {
          error: `Terminating detached ${backend || 'unknown'} executions is not supported.`,
        };
    }
  }

  return { error: `Unknown control action: ${action}` };
}

function formatControlResultAsLinksNotation(result) {
  const lines = [
    'executionControl',
    `  action ${escapeForLinksNotation(result.action)}`,
    `  identifier ${escapeForLinksNotation(result.identifier)}`,
    `  uuid ${escapeForLinksNotation(result.uuid)}`,
    `  status ${escapeForLinksNotation(result.status)}`,
    `  backend ${escapeForLinksNotation(result.backend)}`,
    `  sessionName ${escapeForLinksNotation(result.sessionName)}`,
    `  method ${escapeForLinksNotation(result.method)}`,
  ];

  // Seconds `docker stop` waits before SIGKILL (issue #265).
  if (result.stopTimeout !== null && result.stopTimeout !== undefined) {
    lines.push(`  stopTimeout ${result.stopTimeout}`);
  }

  if (result.processIds) {
    lines.push('  processIds');
    lines.push(formatAsNestedLinksNotation(result.processIds, 2, 2));
  }

  lines.push(`  message ${escapeForLinksNotation(result.message)}`);
  return lines.join('\n');
}

/**
 * Record deliberate stops for Docker attribution, kill recovery and paused
 * sessions.
 */
function tracksStopIntent(options) {
  return (
    options.isolated === 'docker' ||
    Boolean(options.onKillResume) ||
    options.paused === true
  );
}

/**
 * Save the stop timestamp before sending a signal.
 * @param {object} store - Execution store
 * @param {object} record - Execution record
 * @returns {string|undefined} The previous marker, to restore on failure
 */
function markStopRequested(store, record) {
  const options = record.options || {};
  if (!tracksStopIntent(options)) {
    return undefined;
  }
  const previous = options.stopRequestedAt;
  record.options = { ...options, stopRequestedAt: new Date().toISOString() };
  try {
    store.save(record);
  } catch {
    // Best effort: without the marker the session may be recovered once more.
  }
  return previous;
}

function restoreStopRequested(store, record, previous) {
  if (!tracksStopIntent(record.options || {})) {
    return;
  }
  try {
    // The watcher may already have saved terminal state while Docker stopped.
    const current = store.get(record.uuid);
    if (current?.options?.stopRequestedAt === record.options.stopRequestedAt) {
      if (previous === undefined) {
        delete current.options.stopRequestedAt;
      } else {
        current.options.stopRequestedAt = previous;
      }
      store.save(current);
    }
  } catch {
    // Best effort, see markStopRequested.
  }
}

/**
 * Whether a failed docker control command hit a container that has already
 * exited while launch-time recovery is configured: the stop marker alone then
 * cancels the resume the watcher may still be waiting to make.
 * @param {object} record - Execution record
 * @param {object} result - Failed control command result
 * @returns {boolean} Whether the stop marker should stand
 */
function isPendingRecoveryStop(record, result) {
  const options = record.options || {};
  if (options.isolated !== 'docker' || !options.onKillResume) {
    return false;
  }
  const detail = `${result.stderr || ''} ${result.error || ''}`;
  return /is not running/i.test(detail);
}

/**
 * Stop or terminate a detached execution.
 * @param {?object} store - Execution store
 * @param {string} identifier - UUID or session name
 * @param {string} action - ControlAction
 * @param {Function} [runner] - Command runner
 * @param {object} [controlOptions] - {stopTimeout, env} (issue #265)
 * @returns {{success: boolean, output?: string, error?: string}}
 */
function controlExecution(
  store,
  identifier,
  action,
  runner = runCommand,
  controlOptions = {}
) {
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

  const control = getControlCommand(record, action, controlOptions);
  if (control.error) {
    return { success: false, error: control.error };
  }

  // A deliberate stop must not be mistaken for a kill that launch-time
  // recovery should undo (issue #176): `docker stop` escalates to SIGKILL,
  // which exits 137 just like the OOM killer.
  const previousStopRequestedAt = markStopRequested(store, record);
  const result = runner(control.command, control.args);
  if (!result.success && isPendingRecoveryStop(record, result)) {
    // The container already exited and its watcher is waiting out
    // `--on-kill-resume-delay` (issue #181): `docker kill` has nothing to
    // signal, but the marker it left cancels the pending resume.
    return {
      success: true,
      output: formatControlResultAsLinksNotation({
        action,
        identifier,
        uuid: record.uuid,
        status: 'recovery-cancelled',
        backend: record.options.isolated,
        sessionName: record.options.sessionName,
        method: control.method,
        processIds: null,
        message: `Cancelled the pending recovery of detached docker container: ${record.options.sessionName}`,
      }),
    };
  }
  if (!result.success) {
    restoreStopRequested(store, record, previousStopRequestedAt);
    const detail =
      result.stderr || result.error || `exit code ${result.status}`;
    return {
      success: false,
      error: `Failed to ${action} ${record.options.isolated} session "${record.options.sessionName}": ${detail}`,
    };
  }

  // Stopping a paused container ends its pause (issue #263).
  clearPauseAfterControl(store, record, action);
  const output = formatControlResultAsLinksNotation({
    action,
    identifier,
    uuid: record.uuid,
    status: action === ControlAction.STOP ? 'signal-sent' : 'terminated',
    backend: record.options.isolated,
    sessionName: record.options.sessionName,
    method: control.method,
    stopTimeout: control.stopTimeout,
    processIds: collectProcessIds(record, runner),
    message: control.message,
  });

  return { success: true, output };
}

export {
  ControlAction,
  collectDescendantPids,
  collectProcessIds,
  controlExecution,
  formatControlResultAsLinksNotation,
  getControlCommand,
  parseScreenPid,
  runCommand,
};
