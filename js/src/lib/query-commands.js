/**
 * Query and control command handlers.
 *
 * Every option in this module addresses an execution that already exists in
 * the tracking store instead of launching a new one: --status, --list,
 * --upload-log, --stop, --terminate, --pause, --unpause, --attach, --resume,
 * --resume-all and
 * --cleanup, plus --alias and --rename. `dispatchQueryCommand` is the single
 * entry point the CLI calls before it starts interpreting the command line as
 * a command to run.
 */

import { setupQuery } from './docker-setup.js';
import { queryStatus, listExecutions } from './status-formatter.js';
import { ControlAction, controlExecution } from './execution-control.js';
import { attachExecution } from './execution-attach.js';
import { resumeAllExecutions, resumeExecution } from './execution-resume.js';
import { uploadExecutionLog } from './log-uploader.js';
import { snapshotResumeSettings } from './snapshot-resume-options.js';
import { cleanupExecution } from './execution-cleanup.js';
import * as pause from './execution-pause.js';
import { nameExecution } from './execution-identity.js';

/**
 * Print a handler result, returning the process exit code.
 * @param {{success: boolean, output?: string, error?: string, exitCode?: number}} result
 * @returns {number} Exit code
 */
function reportResult(result) {
  if (result.success) {
    if (result.output) {
      console.log(result.output);
    }
    return result.exitCode || 0;
  }
  console.error(`Error: ${result.error}`);
  return result.exitCode || 1;
}

function handleStatusQuery(store, identifier, outputFormat) {
  return reportResult(queryStatus(store, identifier, outputFormat));
}

function handleListQuery(store, outputFormat, options = {}) {
  return reportResult(listExecutions(store, outputFormat, options));
}

async function handleUploadLogQuery(store, identifier, options = {}) {
  const result = await uploadExecutionLog(store, identifier, options);
  if (result.success) {
    return result.exitCode || 0;
  }
  console.error(`Error: ${result.error}`);
  return result.exitCode || 1;
}

function handleControlQuery(store, identifier, action, controlOptions = {}) {
  return reportResult(
    controlExecution(store, identifier, action, undefined, controlOptions)
  );
}

/**
 * Handle --pause / --unpause (issue #263).
 * @param {?object} store - Execution store
 * @param {string} identifier - UUID or session name
 * @param {string} action - pause or unpause
 * @param {object} [options] - {outputFormat, pauseReason, pausedBy}
 * @returns {number} Exit code
 */
function handlePauseQuery(store, identifier, action, options = {}) {
  const deps = {
    outputFormat: options.outputFormat,
    reason: options.pauseReason || null,
    by: options.pausedBy || null,
  };
  return reportResult(
    action === pause.PauseAction.PAUSE
      ? pause.pauseExecution(store, identifier, deps)
      : pause.unpauseExecution(store, identifier, deps)
  );
}

function handleAttachQuery(store, identifier, readOnly) {
  return reportResult(attachExecution(store, identifier, { readOnly }));
}

async function handleResumeQuery(
  store,
  identifier,
  command,
  outputFormat,
  resourceOptions = {}
) {
  return reportResult(
    await resumeExecution(store, identifier, {
      command,
      outputFormat,
      resourceOptions,
      removeOriginal: resourceOptions.removeOriginal === true,
      removeOriginalAfter: resourceOptions.removeOriginalAfter ?? 0,
      snapshotOptions: snapshotResumeSettings(resourceOptions),
    })
  );
}

function handleResumeAllQuery(store, outputFormat) {
  return reportResult(resumeAllExecutions(store, { outputFormat }));
}

/**
 * Handle --cleanup / --cleanup-dry-run.
 * Cleans up stale "executing" records (processes that crashed or were killed),
 * or with a target the Docker containers and snapshot images of one execution.
 * @param {?object} store - Execution store
 * @param {boolean} dryRun - If true, just report what would be cleaned
 * @param {?string} [target] - UUID or session name of one execution
 * @returns {number} Exit code
 */
function handleCleanup(store, dryRun, target = null) {
  if (hasValue(target)) {
    const result = cleanupExecution(store, target, { dryRun });
    if (!result.success && result.output) {
      console.log(result.output);
    }
    return reportResult(result);
  }
  if (!store) {
    console.error('Error: Execution tracking is disabled.');
    return 1;
  }

  const result = store.cleanupStale({ dryRun });

  if (result.errors.length > 0) {
    for (const error of result.errors) {
      console.error(`Error: ${error}`);
    }
  }

  if (result.records.length === 0) {
    console.log('No stale records found.');
    return 0;
  }

  if (dryRun) {
    console.log(
      `Found ${result.records.length} stale record(s) that would be cleaned up:\n`
    );
  } else {
    console.log(`Cleaned up ${result.cleaned} stale record(s):\n`);
  }

  for (const record of result.records) {
    const startTime = new Date(record.startTime).toLocaleString();
    console.log(`  UUID: ${record.uuid}`);
    console.log(`  Command: ${record.command}`);
    console.log(`  Started: ${startTime}`);
    console.log(`  PID: ${record.pid || 'N/A'}`);
    console.log('');
  }

  if (dryRun) {
    console.log('Run with --cleanup to actually clean up these records.');
  }
  return 0;
}

function hasValue(value) {
  return value !== null && value !== undefined;
}

/**
 * Report whether any query/control mode is active.
 * @param {object} options - Parsed wrapper options
 * @returns {boolean} True when the invocation addresses a stored execution
 */
function hasQueryMode(options) {
  return (
    Boolean(
      options.setupStatus ||
      options.setupWait ||
      options.setupRelease ||
      options.setupAbort
    ) ||
    hasValue(options.status) ||
    options.list === true ||
    hasValue(options.uploadLog) ||
    hasValue(options.stop) ||
    hasValue(options.terminate) ||
    hasValue(options.pause) ||
    hasValue(options.unpause) ||
    hasValue(options.attach) ||
    hasValue(options.resume) ||
    options.resumeAll === true ||
    options.cleanup === true ||
    hasValue(options.alias) ||
    hasValue(options.rename)
  );
}

/**
 * Run the query/control mode selected by the wrapper options, if any.
 * @param {object} options - Parsed wrapper options
 * @param {object} context - {store, command}
 * @returns {Promise<?number>} Exit code, or null when no query mode is active
 */
async function dispatchQueryCommand(options, context = {}) {
  const store = context.store || null;
  const outputFormat = options.outputFormat;

  if (
    options.setupStatus ||
    options.setupWait ||
    options.setupRelease ||
    options.setupAbort
  ) {
    try {
      console.log(JSON.stringify(await setupQuery(store, options)));
      return 0;
    } catch (error) {
      return reportResult({ success: false, error: error.message });
    }
  }
  if (hasValue(options.status)) {
    return handleStatusQuery(store, options.status, outputFormat);
  }
  if (options.list) {
    return handleListQuery(store, outputFormat, { running: options.running });
  }
  if (hasValue(options.uploadLog)) {
    return handleUploadLogQuery(store, options.uploadLog, options);
  }
  if (hasValue(options.stop)) {
    return handleControlQuery(store, options.stop, ControlAction.STOP, {
      stopTimeout: options.stopTimeout,
    });
  }
  if (hasValue(options.terminate)) {
    return handleControlQuery(
      store,
      options.terminate,
      ControlAction.TERMINATE
    );
  }
  if (hasValue(options.pause)) {
    return handlePauseQuery(store, options.pause, 'pause', options);
  }
  if (hasValue(options.unpause)) {
    return handlePauseQuery(store, options.unpause, 'unpause', options);
  }
  if (hasValue(options.attach)) {
    return handleAttachQuery(store, options.attach, options.readOnly === true);
  }
  if (hasValue(options.resume)) {
    return await handleResumeQuery(
      store,
      options.resume,
      context.command || null,
      outputFormat,
      options
    );
  }
  if (options.resumeAll) {
    return handleResumeAllQuery(store, outputFormat);
  }
  if (options.cleanup) {
    return handleCleanup(store, options.cleanupDryRun, options.cleanupTarget);
  }
  if (hasValue(options.alias) || hasValue(options.rename)) {
    const rename = hasValue(options.rename);
    return reportResult(
      nameExecution(
        store,
        rename ? options.rename : options.alias,
        options.newName,
        { rename }
      )
    );
  }

  return null;
}

export {
  dispatchQueryCommand,
  hasQueryMode,
  handleAttachQuery,
  handleCleanup,
  handleControlQuery,
  handleListQuery,
  handlePauseQuery,
  handleResumeAllQuery,
  handleResumeQuery,
  handleStatusQuery,
  handleUploadLogQuery,
  reportResult,
};
