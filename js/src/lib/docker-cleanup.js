import { spawn, spawnSync } from 'node:child_process';
import path from 'node:path';
import { ensureDockerWatcher } from './docker-watcher.js';
import {
  hasInteractiveTerminal,
  spawnInteractiveTerminal,
} from './interactive-terminal.js';
import {
  appendLogFile,
  createShellLogFooterSnippet,
  FATAL_MARKER_TAIL_BYTES,
  readLogTail,
  shellQuote,
} from './isolation-log-utils.js';
import { isOomKillOfCommand, resolveMemoryExhaustion } from './exit-reason.js';
import {
  buildDockerPostMortemSnippet,
  buildDockerRemovalNoteSnippet,
  buildDockerStateSnippet,
  buildDockerStillRunningNoteSnippet,
  buildDockerWaitForExitSnippet,
  DOCKER_STATE_INSPECT_FORMAT,
  formatContainerPostMortem,
  formatContainerRemovalNote,
  normalizeDockerTimestamp,
  SHELL_VARS,
} from './docker-post-mortem.js';
import {
  buildDetachedFinalizeSnippet,
  buildKeptReasonCommand,
} from './detached-finalize.js';
import {
  buildCgroupMemoryLogSnippet,
  buildCgroupSamplerStartSnippet,
  buildCgroupSamplerStopSnippet,
} from './cgroup-memory.js';
import { snapshotImageCleanupSnippet } from './docker-snapshot-safety.js';
import * as cpuMonitor from './cpu-penalty-monitor.js';
import { deadlineScript } from './execution-deadline.js';
import { buildExitEvidenceSnippet } from './exit-evidence.js';
import { buildRecoverySnippet } from './execution-recovery.js';

const DOCKER_CONTAINER_CLEANUP_POLICY = {
  DEFAULT: 'default',
  ALWAYS: 'always',
  KEEP: 'keep',
  KEEP_ON_FAIL: 'keep-on-fail',
};

function getDockerCommand() {
  return process.env.START_DOCKER_BIN || 'docker';
}

function getDockerSpawnOptions(options = {}) {
  if (process.platform === 'win32' && process.env.START_DOCKER_BIN) {
    return { ...options, shell: true };
  }
  return options;
}

function getDockerContainerCleanupPolicy(options = {}) {
  if (options.keepContainer) {
    return DOCKER_CONTAINER_CLEANUP_POLICY.KEEP;
  }
  if (options.keepContainerOnFail) {
    return DOCKER_CONTAINER_CLEANUP_POLICY.KEEP_ON_FAIL;
  }
  if (options.alwaysCleanupContainer || options.autoRemoveDockerContainer) {
    return DOCKER_CONTAINER_CLEANUP_POLICY.ALWAYS;
  }
  return DOCKER_CONTAINER_CLEANUP_POLICY.DEFAULT;
}

function isAbnormalDockerExit(exitCode, oomKilled = false) {
  return exitCode !== 0 || oomKilled === true;
}

function shouldCleanupDockerContainer(policy, exitCode, oomKilled = false) {
  if (policy === DOCKER_CONTAINER_CLEANUP_POLICY.ALWAYS) {
    return true;
  }
  if (policy === DOCKER_CONTAINER_CLEANUP_POLICY.DEFAULT) {
    return !isAbnormalDockerExit(exitCode, oomKilled);
  }
  if (policy === DOCKER_CONTAINER_CLEANUP_POLICY.KEEP_ON_FAIL) {
    return !isAbnormalDockerExit(exitCode, oomKilled);
  }
  return false;
}

function getDockerContainerCleanupInstructions(containerName) {
  return [
    `Container kept for investigation: ${containerName}`,
    `Re-enter while running: $ --attach ${containerName}`,
    `Continue the stored command: $ --resume ${containerName}`,
    `Run another command (legacy containers snapshot the filesystem into a new container): $ --resume ${containerName} -- <command>`,
    `Remove when done: docker rm -f ${containerName}`,
  ].join('\n');
}

function appendDockerContainerCleanupPolicyMessage(
  message,
  containerName,
  policy
) {
  if (policy === DOCKER_CONTAINER_CLEANUP_POLICY.KEEP) {
    return `${message}\n${getDockerContainerCleanupInstructions(containerName)}`;
  }
  if (policy === DOCKER_CONTAINER_CLEANUP_POLICY.KEEP_ON_FAIL) {
    return (
      `${message}\nContainer will be removed after successful completion.` +
      `\nContainer will be kept if the command fails or Docker reports OOMKilled.` +
      `\nRemove when done: docker rm -f ${containerName}`
    );
  }
  if (policy === DOCKER_CONTAINER_CLEANUP_POLICY.DEFAULT) {
    return (
      `${message}\nContainer will be removed after successful completion.` +
      `\nContainer will be kept if the command fails or Docker reports OOMKilled.` +
      `\nRemove when done: docker rm -f ${containerName}`
    );
  }
  return `${message}\nContainer will be removed after command completes.`;
}

/**
 * Read a finished container's post-mortem facts in a single `docker inspect`.
 *
 * The attached path only ever inspected `State.OOMKilled`, which left its
 * "Container kept for investigation" message unable to say *why* the container
 * died — the same gap the detached watcher had (issue #171.1). Reading the
 * facts once, before any `docker rm`, also makes them available to the removal
 * path, where the container is about to stop existing (issue #171.3).
 *
 * @param {string} containerName - Container to inspect
 * @returns {object|null} Facts accepted by the `docker-post-mortem` formatters,
 *   or null when the container could not be inspected at all
 */
function readDockerContainerState(containerName) {
  const inspect = (format) => {
    const result = spawnSync(
      getDockerCommand(),
      ['inspect', '-f', format, containerName],
      getDockerSpawnOptions({
        encoding: 'utf8',
        env: process.env,
        stdio: ['pipe', 'pipe', 'pipe'],
      })
    );
    if (result.error || result.status !== 0) {
      return null;
    }
    return String(result.stdout || '').trim();
  };
  const state = inspect(DOCKER_STATE_INSPECT_FORMAT);
  if (state === null) {
    return null;
  }
  const [exitCode, oomKilled, startedAt, finishedAt] = state.split(/\s+/);
  // `State.Error` is free-form text that may contain spaces, so it cannot ride
  // along in the whitespace-separated template above.
  const error = inspect('{{.State.Error}}');
  const parsedExit = Number.parseInt(exitCode, 10);
  return {
    containerName,
    exitCode: Number.isFinite(parsedExit) ? parsedExit : null,
    oomKilled:
      oomKilled === 'true' ? true : oomKilled === 'false' ? false : null,
    startedAt: normalizeDockerTimestamp(startedAt),
    finishedAt: normalizeDockerTimestamp(finishedAt),
    error: error || null,
  };
}

/**
 * Write the post-mortem for an attached run into its log and return the same
 * text for the console message.
 *
 * Kept and removed containers both get their facts recorded — a kept container
 * gets the full block, a removed one the single line — so the log of an
 * attached run carries exactly what the detached watcher writes (issues #171.2
 * and #171.3).
 *
 * @param {object} params - Container name, inspected state, log path, and
 *   whether the container was removed
 * @returns {string} Message lines to append, or '' when nothing is known
 */
function recordAttachedDockerPostMortem({
  containerName,
  state,
  logPath = null,
  removed = false,
}) {
  if (!state) {
    return '';
  }
  const facts = { ...state, containerName };
  const text = removed
    ? formatContainerRemovalNote(facts)
    : formatContainerPostMortem(facts);
  if (logPath) {
    appendLogFile(logPath, `\n${text}`);
  }
  return `\n${text.trimEnd()}`;
}

function readDockerContainerStatus(containerName) {
  const result = spawnSync(
    getDockerCommand(),
    ['inspect', '-f', '{{.State.Status}}', containerName],
    getDockerSpawnOptions({
      encoding: 'utf8',
      env: process.env,
      stdio: ['pipe', 'pipe', 'pipe'],
    })
  );
  if (result.error || result.status !== 0) {
    return null;
  }
  return String(result.stdout || '').trim() || null;
}

function removeDockerContainer(containerName, logPath = null) {
  const result = spawnSync(
    getDockerCommand(),
    ['rm', '-f', containerName],
    getDockerSpawnOptions({
      encoding: 'utf8',
      env: process.env,
      stdio: ['pipe', 'pipe', 'pipe'],
    })
  );
  const output = `${result.stdout || ''}${result.stderr || ''}`;
  if (logPath && output) {
    appendLogFile(logPath, output.endsWith('\n') ? output : `${output}\n`);
  }
  return !result.error && result.status === 0;
}

/**
 * Exit codes of a process that aborted itself: SIGABRT (134) and SIGSEGV (139).
 * These are exactly the codes a runtime produces when it dies on its own memory
 * limit — Node/V8 prints `FATAL ERROR: Reached heap limit ...` and aborts — long
 * before the container limit is reached, so the kernel never OOM-kills anything
 * and `State.OOMKilled` stays `false` (issue #165).
 */
const SELF_ABORT_EXIT_CODES = [134, 139];

/**
 * Appended to the kept-container reason for a self-abort exit code, so the
 * footer stops asserting the opposite of the `FATAL ERROR` printed a few lines
 * above it. The footer is the string downstream tooling greps.
 */
const OOM_FLAG_BLIND_NOTE =
  'a runtime self-abort on its own memory limit is invisible to this flag - ' +
  'check the log above for a fatal memory marker';
const STICKY_OOM_NOTE =
  'container-wide, sticky flag without exit-time attribution';

/**
 * Shell fragment computing `$__start_command_reason` for the kept footer.
 * @returns {string} Shell command
 */
function buildDockerKeptReasonSnippet() {
  return (
    '__start_command_reason="exitCode=$__start_command_exit oomKilled=$__start_command_oom"; ' +
    '[ "$__start_command_oom" != true ] || ' +
    `__start_command_reason="$__start_command_reason (${STICKY_OOM_NOTE})"; ` +
    `case "$__start_command_exit" in ${SELF_ABORT_EXIT_CODES.join('|')}) ` +
    '[ "$__start_command_oom" = true ] || ' +
    `__start_command_reason="$__start_command_reason (${OOM_FLAG_BLIND_NOTE})";; ` +
    'esac'
  );
}

/**
 * Lines appended to an attached session's message when the container is kept
 * because the command failed. A runtime that aborts on its own memory limit
 * never trips `State.OOMKilled`, so a bare `oomKilled false` would contradict
 * the `FATAL ERROR` the runtime just printed into this very log (issue #165).
 * Best effort: the tail is read right after the child exits.
 *
 * @param {object} params - Container name, exit code, OOM flag and log path
 * @returns {string} Message lines to append
 */
function buildAttachedDockerKeptMessage({
  containerName,
  exitCode,
  oomKilled,
  logPath,
}) {
  const logTail = logPath
    ? readLogTail(logPath, FATAL_MARKER_TAIL_BYTES)
    : null;
  let message;
  if (oomKilled !== true) {
    message = `\nContainer kept because the command failed.`;
  } else if (isOomKillOfCommand({ exitCode, oomKilled, logTail })) {
    message = `\nContainer kept because Docker reports it was OOM-killed.`;
  } else {
    // The flag is container-wide (#180): a child was OOM-killed, the command
    // itself exited on its own.
    message = `\nContainer kept because Docker reports a process in it was OOM-killed.`;
  }
  const memory = resolveMemoryExhaustion({
    exitCode,
    logTail,
    oomKilled,
  });
  if (memory) {
    message += `\nMemory exhaustion detected in the log: ${memory.memoryExhaustedReason}`;
  }
  return `${message}\nRemove when done: docker rm -f ${containerName}`;
}

function buildDockerKeptLogSnippet(
  containerName,
  quotedLogPath,
  executionId,
  attemptNumber
) {
  const quotedName = shellQuote(containerName);
  const reason = buildKeptReasonCommand(
    executionId,
    attemptNumber,
    quotedLogPath
  );
  return (
    `${buildDockerKeptReasonSnippet()}; ` +
    `if __start_command_attributed=$(${reason}); then [ -z "$__start_command_attributed" ] || __start_command_reason=$__start_command_attributed; fi; ` +
    `printf '\\nContainer kept for investigation: %s\\nReason: %s\\n` +
    `Re-enter while running: $ --attach %s\\n` +
    `Continue the stored command: $ --resume %s\\n` +
    `Run another command (legacy containers snapshot the filesystem into a new container): $ --resume %s -- <command>\\n` +
    `Remove when done: docker rm -f %s\\n' ` +
    `${quotedName} "$__start_command_reason" ` +
    `${quotedName} ${quotedName} ${quotedName} ${quotedName} >> ${quotedLogPath}`
  );
}

function buildSuccessfulNonOomCondition() {
  return (
    '[ "$__start_command_exit" -eq 0 ] 2>/dev/null && ' +
    '[ "$__start_command_oom" != true ]'
  );
}

/**
 * Build the POSIX shell run by the detached completion watcher.
 *
 * The watcher is the only observer left once `start --detached` returns, so it
 * carries three responsibilities that used to be missing or deferred:
 *   1. it reads the container's post-mortem facts out of a single
 *      `docker inspect` (issue #171.1);
 *   2. it writes those facts into the log on every path — kept *and* removed —
 *      so an operator reading the log never has to reconstruct them from a
 *      container that no longer exists (issues #171.2, #171.3);
 *   3. it hands the same facts to the finalizer so the execution record stops
 *      being `executing` forever (issue #170.1).
 *
 * It only does any of that once the container has really exited: the return of
 * `docker logs -f` / `docker wait` is not proof of exit (issue #174). A
 * container that is somehow still running afterwards is never removed, gets no
 * `Exit Code:` footer and is never finalized — its record stays `executing`.
 *
 * With `recoverOnKill` (issue #176), a killed main process (exit 137, or
 * `OOMKilled` without a usable exit code, issue #178) is first handed to the
 * recovery entry point. When it resumes the container, this watcher stops
 * here — a new one follows the resumed run — and cleanup, footer and
 * finalization are left to whichever watcher sees the last run end.
 *
 * @param {string} containerName - Docker container name
 * @param {string} policy - One of DOCKER_CONTAINER_CLEANUP_POLICY
 * @param {string|null} logPath - Log file to append to, or null
 * @param {string|null} [executionId] - Execution UUID to finalize, or null
 * @param {{since?: string, recoverOnKill?: boolean}} [watcherOptions] -
 *   `since` limits `docker logs` to output after a restart, so a resumed run
 *   does not copy the previous run's output into the log again
 * @returns {string} The shell script
 */
function buildDetachedDockerCompletionScript(
  containerName,
  policy,
  logPath,
  executionId = null,
  watcherOptions = {}
) {
  const quotedName = shellQuote(containerName);
  const imageCleanup = snapshotImageCleanupSnippet(
    containerName,
    logPath ? `>> ${shellQuote(logPath)} 2>&1` : '>/dev/null 2>&1'
  );
  // The container's cgroup disappears with it, so its memory counters are
  // sampled while it runs (issue #182).

  const parts = [
    buildCgroupSamplerStartSnippet(containerName),
    'start_timed_out=false',
  ];
  const cpuStart = cpuMonitor.startSnippet(
    executionId,
    containerName,
    watcherOptions.attemptNumber || 1,
    watcherOptions.cpuOptions
  );
  if (cpuStart) {
    parts.push(cpuStart);
  }
  const deadline = watcherOptions.timeoutMs;
  const waitForDeadline = deadline
    ? 'kill -TERM "$start_deadline_pid" 2>/dev/null; wait "$start_deadline_pid" 2>/dev/null; if [ "$?" = 124 ]; then start_timed_out=true; fi'
    : ':';
  if (deadline) {
    const elapsed = watcherOptions.startedAt
      ? Math.max(0, Date.now() - Date.parse(watcherOptions.startedAt)) || 0
      : 0;
    const script = deadlineScript(
      containerName,
      Math.max(1, deadline - elapsed),
      watcherOptions.stopTimeout
    );
    parts.push(`( ${script} ) & start_deadline_pid=$!`);
  }
  // Everything that assumes the container has exited: cleanup, footer and
  // finalization. Guarded as a whole by `.State.Running` below.
  // `removed` tells the finalizer whether the cleanup policy removed the
  // container (issue #225).
  const removed = SHELL_VARS.removed;
  const exited = [`${removed}=false`];

  if (logPath) {
    const quotedLogPath = shellQuote(logPath);
    const removalNote = buildDockerRemovalNoteSnippet(
      containerName,
      quotedLogPath
    );
    const postMortem = buildDockerPostMortemSnippet(
      containerName,
      quotedLogPath
    );
    const memory = buildCgroupMemoryLogSnippet(quotedLogPath);
    const remove = `${imageCleanup.capture}; if docker rm -f ${quotedName} >> ${quotedLogPath} 2>&1; then ${removed}=true; ${imageCleanup.remove}; fi; ${removalNote}; ${memory}`;
    const keep = `${postMortem}; ${memory}; ${buildDockerKeptLogSnippet(containerName, quotedLogPath, executionId, watcherOptions.attemptNumber)}`;

    const since = watcherOptions.since
      ? ` --since ${shellQuote(watcherOptions.since)}`
      : '';
    if (watcherOptions.attemptNumber) {
      const capture = shellQuote(
        path.join(import.meta.dirname, 'detached-output.js')
      );
      parts.push(
        `docker logs -f --timestamps${since} ${quotedName} 2>&1 | ${shellQuote(process.execPath)} ${capture} ${quotedLogPath} ${watcherOptions.attemptNumber} ${shellQuote(watcherOptions.since)}`
      );
    } else {
      parts.push(
        `docker logs -f${since} ${quotedName} >> ${quotedLogPath} 2>&1`
      );
    }
    parts.push(buildDockerWaitForExitSnippet(containerName, quotedLogPath));
    if (deadline) {
      parts.push(waitForDeadline);
    }
    parts.push(cpuMonitor.stopSnippet());
    parts.push(buildCgroupSamplerStopSnippet());
    parts.push(buildDockerStateSnippet(containerName));
    parts.push(buildExitEvidenceSnippet(containerName, quotedLogPath));
    if (policy === DOCKER_CONTAINER_CLEANUP_POLICY.ALWAYS) {
      exited.push(remove);
    } else if (
      policy === DOCKER_CONTAINER_CLEANUP_POLICY.DEFAULT ||
      policy === DOCKER_CONTAINER_CLEANUP_POLICY.KEEP_ON_FAIL
    ) {
      exited.push(
        `if ${buildSuccessfulNonOomCondition()}; then ${remove}; else ${keep}; fi`
      );
    } else {
      // KEEP: the container is never removed, so the log used to end with the
      // raw command output and nothing else. The post-mortem is exactly the
      // information an operator needs before deciding what to do with it.
      exited.push(keep);
    }
    exited.push(`${createShellLogFooterSnippet()} >> ${quotedLogPath}`);
  } else {
    parts.push(`docker wait ${quotedName} >/dev/null 2>&1`);
    parts.push(buildDockerWaitForExitSnippet(containerName));
    if (deadline) {
      parts.push(waitForDeadline);
    }
    parts.push(cpuMonitor.stopSnippet());
    parts.push(buildCgroupSamplerStopSnippet());
    parts.push(buildDockerStateSnippet(containerName));
    if (policy === DOCKER_CONTAINER_CLEANUP_POLICY.ALWAYS) {
      exited.push(
        `${imageCleanup.capture}; if docker rm -f ${quotedName} >/dev/null 2>&1; then ${removed}=true; ${imageCleanup.remove}; fi`
      );
    } else if (
      policy === DOCKER_CONTAINER_CLEANUP_POLICY.DEFAULT ||
      policy === DOCKER_CONTAINER_CLEANUP_POLICY.KEEP_ON_FAIL
    ) {
      exited.push(
        `if ${buildSuccessfulNonOomCondition()}; then ${imageCleanup.capture}; if docker rm -f ${quotedName} >/dev/null 2>&1; then ${removed}=true; ${imageCleanup.remove}; fi; fi`
      );
    }
  }

  if (executionId) {
    // Last, so the record is only marked terminal once the log is complete.
    exited.push(
      buildDetachedFinalizeSnippet(executionId, watcherOptions.attemptNumber)
    );
  }

  const stillRunning = logPath
    ? buildDockerStillRunningNoteSnippet(containerName, shellQuote(logPath))
    : ':';
  let recovery = '';
  if (executionId && watcherOptions.recoverOnKill) {
    recovery = `elif ${deadline ? '[ "$start_timed_out" != true ] && ' : ''}${buildRecoverySnippet(executionId)}; then :; `;
  }
  parts.push(
    `if [ "$${SHELL_VARS.running}" = true ]; then ${stillRunning}; ` +
      `${recovery}else ${exited.length ? exited.join('; ') : ':'}; fi`
  );

  return parts.join('; ');
}

/**
 * Start the detached completion watcher.
 * @param {string} containerName - Docker container name
 * @param {string} policy - One of DOCKER_CONTAINER_CLEANUP_POLICY
 * @param {string|null} logPath - Log file to append to, or null
 * @param {string|null} [executionId] - Execution UUID to finalize, or null
 * @param {{since?: string, recoverOnKill?: boolean, containerId?: string, ownerAttempt?: number, attemptNumber?: number}} [watcherOptions] - See
 *   `buildDetachedDockerCompletionScript`
 * @returns {boolean|"running"} Spawn receipt or an existing verified watcher
 */
function startDetachedDockerCompletionWatcher(
  containerName,
  policy,
  logPath,
  executionId = null,
  watcherOptions = {}
) {
  if (watcherOptions.timeoutMs) {
    watcherOptions = {
      ...watcherOptions,
      startedAt: readDockerContainerState(containerName)?.startedAt,
    };
  }
  return ensureDockerWatcher(
    executionId,
    watcherOptions.ownerAttempt ?? watcherOptions.attemptNumber ?? 1,
    watcherOptions.containerId || containerName,
    logPath,
    (marker) => {
      const watcher = spawn(
        'sh',
        [
          '-c',
          buildDetachedDockerCompletionScript(
            containerName,
            policy,
            logPath,
            executionId,
            watcherOptions
          ),
          marker,
        ],
        {
          detached: true,
          stdio: 'ignore',
        }
      );
      watcher.on('error', (error) => {
        if (
          process.env.START_DEBUG === '1' ||
          process.env.START_DEBUG === 'true'
        ) {
          console.error(`[DEBUG] completion watcher failed: ${error.message}`);
        }
      });
      watcher.unref();
      return watcher.pid;
    }
  );
}

function spawnAttachedDocker(dockerArgs, logPath, env) {
  if (hasInteractiveTerminal() && !getDockerSpawnOptions().shell) {
    return spawnInteractiveTerminal(getDockerCommand(), dockerArgs, {
      env,
      logPath,
      retryResize: true,
    });
  }
  if (!logPath) {
    return spawn(
      getDockerCommand(),
      dockerArgs,
      getDockerSpawnOptions({ stdio: 'inherit', env })
    );
  }

  const child = spawn(
    getDockerCommand(),
    dockerArgs,
    getDockerSpawnOptions({
      env,
      stdio: ['inherit', 'pipe', 'pipe'],
    })
  );
  const tee = (chunk, stream) => {
    stream.write(chunk);
    appendLogFile(logPath, chunk.toString());
  };
  child.stdout.on('data', (chunk) => tee(chunk, process.stdout));
  child.stderr.on('data', (chunk) => tee(chunk, process.stderr));
  return child;
}

export {
  buildAttachedDockerKeptMessage,
  DOCKER_CONTAINER_CLEANUP_POLICY,
  SELF_ABORT_EXIT_CODES,
  OOM_FLAG_BLIND_NOTE,
  STICKY_OOM_NOTE,
  buildDockerKeptReasonSnippet,
  getDockerCommand,
  getDockerSpawnOptions,
  getDockerContainerCleanupPolicy,
  isAbnormalDockerExit,
  shouldCleanupDockerContainer,
  getDockerContainerCleanupInstructions,
  appendDockerContainerCleanupPolicyMessage,
  readDockerContainerState,
  readDockerContainerStatus,
  recordAttachedDockerPostMortem,
  removeDockerContainer,
  buildDetachedDockerCompletionScript,
  startDetachedDockerCompletionWatcher,
  spawnAttachedDocker,
};
