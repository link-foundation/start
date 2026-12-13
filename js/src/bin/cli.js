#!/usr/bin/env bun

const process = require('process');
const os = require('os');
const path = require('path');

// Import modules
const { processCommand } = require('../lib/substitution');
const {
  parseArgs,
  hasIsolation,
  getEffectiveMode,
  generateUUID,
} = require('../lib/args-parser');
const {
  runIsolated,
  runAsIsolatedUser,
  getTimestamp,
  createLogHeader,
  createLogFooter,
  appendLogFile,
  createLogPath,
  getDefaultDockerImage,
  buildDockerRuntimeStatusLines,
  buildDockerRuntimeMetadata,
} = require('../lib/isolation');
const {
  createIsolatedUser,
  deleteUser,
  hasSudoAccess,
  getCurrentUserGroups,
} = require('../lib/user-manager');
const { handleFailure } = require('../lib/failure-handler');
const { ExecutionStore, ExecutionRecord } = require('../lib/execution-store');
const { reconcileFinalizedRecord } = require('../lib/detached-finalize');
const { dispatchQueryCommand, hasQueryMode } = require('../lib/query-commands');
const { handleVersionGate } = require('../lib/version-gate');
const { createNaturalLanguageRunner } = require('../lib/natural-language-cli');
const { createStartBlock, createFinishBlock } = require('../lib/output-blocks');
const { runWithBunSpawn, runWithNodeSpawn } = require('../lib/spawn-helpers');
const { hasInteractiveTerminal } = require('../lib/interactive-terminal');
const { resolveChildExitCode } = require('../lib/exit-reason');
const { printUsage } = require('../lib/usage');
const { buildDisplayCommand, getCommandName } = require('../lib/shell-utils');
const launchIdentity = require('../lib/launch-identity');

// A closed stdout/stderr pipe (`$ --version | head -1`) must neither crash
// start nor replace the command's exit code: drop the failed output and keep
// running, logging and recording as usual (issue #222).
for (const stream of [process.stdout, process.stderr]) {
  stream.on('error', (err) => {
    if (err.code !== 'EPIPE' && err.code !== 'ERR_STREAM_DESTROYED') {
      throw err;
    }
  });
}

// Configuration from environment variables
const config = {
  // Disable automatic issue creation (useful for testing)
  disableAutoIssue:
    process.env.START_DISABLE_AUTO_ISSUE === '1' ||
    process.env.START_DISABLE_AUTO_ISSUE === 'true',
  // Disable log upload
  disableLogUpload:
    process.env.START_DISABLE_LOG_UPLOAD === '1' ||
    process.env.START_DISABLE_LOG_UPLOAD === 'true',
  // Custom log directory (defaults to OS temp)
  logDir: process.env.START_LOG_DIR || null,
  // Verbose mode
  verbose:
    process.env.START_VERBOSE === '1' || process.env.START_VERBOSE === 'true',
  // Disable substitutions/aliases
  disableSubstitutions:
    process.env.START_DISABLE_SUBSTITUTIONS === '1' ||
    process.env.START_DISABLE_SUBSTITUTIONS === 'true',
  // Custom substitutions file path
  substitutionsPath: process.env.START_SUBSTITUTIONS_PATH || null,
  // Use command-stream library for command execution (experimental)
  useCommandStream:
    process.env.START_USE_COMMAND_STREAM === '1' ||
    process.env.START_USE_COMMAND_STREAM === 'true',
  // Disable execution tracking
  disableTracking:
    process.env.START_DISABLE_TRACKING === '1' ||
    process.env.START_DISABLE_TRACKING === 'true',
  // Custom app folder for storing execution records (defaults to ~/.start-command)
  appFolder:
    process.env.START_APP_FOLDER || path.join(os.homedir(), '.start-command'),
};

// Global execution store instance (initialized lazily)
let executionStore = null;

// Global reference to current execution record for cleanup on signals
// This allows us to mark the execution as completed if the process is interrupted
let currentExecutionRecord = null;

/**
 * Get the execution store instance
 * @returns {ExecutionStore}
 */
function getExecutionStore() {
  if (!executionStore && !config.disableTracking) {
    executionStore = new ExecutionStore({
      appFolder: config.appFolder || undefined,
      verbose: config.verbose,
    });
  }
  return executionStore;
}

/**
 * Cleanup handler for signals and process exit
 * Marks the current execution as completed with an appropriate exit code
 * @param {string} signal - The signal that triggered the cleanup (e.g., 'SIGINT', 'SIGTERM')
 * @param {number} exitCode - The exit code to use
 */
function cleanupExecution(signal, exitCode) {
  if (currentExecutionRecord && executionStore) {
    // Signal-based exit codes:
    // SIGINT (Ctrl+C): 130 (128 + 2)
    // SIGTERM: 143 (128 + 15)
    // SIGHUP: 129 (128 + 1)
    currentExecutionRecord.complete(exitCode);
    try {
      executionStore.save(currentExecutionRecord);
      if (config.verbose) {
        console.error(
          `\n[Tracking] Execution ${currentExecutionRecord.uuid} marked as completed (${signal}, exit code: ${exitCode})`
        );
      }
    } catch (err) {
      if (config.verbose) {
        console.error(
          `[Tracking] Warning: Could not save execution record on ${signal}: ${err.message}`
        );
      }
    }
    // Clear the reference to prevent double cleanup
    currentExecutionRecord = null;
  }
}

// Set up signal handlers to ensure execution status is updated on interruption
// SIGINT (Ctrl+C) - exit code 130 (128 + signal number 2)
process.on('SIGINT', () => {
  cleanupExecution('SIGINT', 130);
  process.exit(130);
});

// SIGTERM (kill command) - exit code 143 (128 + signal number 15)
process.on('SIGTERM', () => {
  cleanupExecution('SIGTERM', 143);
  process.exit(143);
});

// SIGHUP (terminal closed) - exit code 129 (128 + signal number 1)
process.on('SIGHUP', () => {
  cleanupExecution('SIGHUP', 129);
  process.exit(129);
});

// Get all arguments passed after the command
const args = process.argv.slice(2);

// Handle --version and empty-argument invocations before parsing (issue #22).
if (handleVersionGate(args, config.verbose)) {
  process.exit(0);
}

// Parse wrapper options and command
let parsedArgs;
try {
  parsedArgs = parseArgs(args);
} catch (err) {
  console.error(`Error: ${err.message}`);
  process.exit(1);
}

const { wrapperOptions, command: parsedCommand } = parsedArgs;
if (wrapperOptions.help) {
  printUsage();
  process.exit(0);
}

// Query/control modes (--status, --list, --attach, --resume, ...) address an
// execution that already exists, so they never need a command of their own.
const isQueryMode = hasQueryMode(wrapperOptions);

// Check if no command was provided
if (!isQueryMode && (!parsedCommand || parsedCommand.trim() === '')) {
  console.error('Error: No command provided');
  printUsage();
  process.exit(1);
}

// Process through substitution engine (unless disabled)
let command = parsedCommand;
let substitutionResult = null;

// Natural language mode routes the input to the agents instead of the shell,
// so pattern recognition is disabled (the input is not a command).
const naturalLanguage = createNaturalLanguageRunner(
  wrapperOptions,
  parsedArgs.rawCommand.join(' ')
);

// A --use-formal-ai request bypasses shell execution and substitutions.
const useFormalAi = wrapperOptions.useFormalAi;
const skipSubstitutions =
  config.disableSubstitutions || useFormalAi || naturalLanguage.enabled;
if (!skipSubstitutions && parsedCommand?.trim()) {
  substitutionResult = processCommand(parsedCommand, {
    customLinoPath: config.substitutionsPath,
    verbose: config.verbose,
  });

  if (substitutionResult.matched) {
    command = substitutionResult.command;
    if (config.verbose) {
      console.log(`[Substitution] "${parsedCommand}" -> "${command}"`);
      console.log('');
    }
  }
}

// Determine if we should use command-stream
// Can be enabled via --use-command-stream flag or START_USE_COMMAND_STREAM env var
const useCommandStream =
  wrapperOptions.useCommandStream || config.useCommandStream;

// Generate session ID if not provided (auto-generate UUID)
const sessionId = wrapperOptions.sessionId || generateUUID();
// How this launch uses its execution id (issue #229), set before dispatch
let launch = null;

async function finishCommand(exitCode) {
  await naturalLanguage.settle();
  process.exit(exitCode);
}

// Main execution
(async () => {
  if (isQueryMode) {
    const queryExitCode = await dispatchQueryCommand(wrapperOptions, {
      store: getExecutionStore(),
      command: command && command.trim() ? command : null,
    });
    process.exit(queryExitCode === null ? 0 : queryExitCode);
  }

  // An explicit --session-id must not overwrite a tracked execution (#229).
  try {
    launch = launchIdentity.prepareLaunch(
      getExecutionStore(),
      wrapperOptions,
      sessionId,
      createLogPath(wrapperOptions.isolated || 'direct', sessionId)
    );
  } catch (error) {
    console.error(`Error: ${error.message}`);
    process.exit(1);
  }

  // Mirror receipts alongside a --use-formal-ai run (that path bypasses the
  // shell, so logging can complete while the request runs).
  if (!launch.nested && useFormalAi) {
    naturalLanguage.startMirror();
  }
  if (useFormalAi) {
    const { requestText, runFormalAiCli } = require('../lib/formal-ai-cli');
    const request = requestText(parsedArgs.rawCommand);
    const store = getExecutionStore();
    return finishCommand(
      await runFormalAiCli({ request, sessionId, launch, store, config })
    );
  }

  // Natural language mode: the agents answer the task; the shell does not run.
  const naturalLanguageExit = await naturalLanguage.runAsExecution(
    launch.nested
  );
  if (naturalLanguageExit !== null) {
    return finishCommand(naturalLanguageExit);
  }

  if (wrapperOptions.isolated === 'docker') {
    const {
      resolveResourceOptions,
    } = require('../lib/docker-resource-options');
    Object.assign(
      wrapperOptions,
      resolveResourceOptions(
        wrapperOptions,
        require('../lib/execution-control').runCommand
      )
    );
  }
  if (hasIsolation(wrapperOptions) || wrapperOptions.user) {
    await runWithIsolation(
      wrapperOptions,
      command,
      useCommandStream,
      sessionId
    );
  } else {
    if (useCommandStream && !hasInteractiveTerminal()) {
      await runDirectWithCommandStream(
        command,
        parsedCommand,
        substitutionResult,
        sessionId
      );
    } else {
      await runDirect(command, sessionId);
    }
  }
})();

/**
 * Run command in isolation mode
 * @param {object} options - Wrapper options
 * @param {string} cmd - Command to execute
 * @param {boolean} useCommandStream - Whether to use command-stream for isolation
 * @param {string} sessionId - Session UUID for tracking
 */
async function runWithIsolation(
  options,
  cmd,
  useCommandStream = false,
  sessionId
) {
  const environment = options.isolated;
  const mode = getEffectiveMode(options);
  const startTime = getTimestamp();
  const startTimeMs = Date.now();

  let effectiveImage = options.image;
  if (environment === 'docker' && !effectiveImage) {
    effectiveImage = getDefaultDockerImage();
  }

  // Create log file path (an appended attempt keeps the execution's log)
  const logFilePath = launch.logPath;

  // Get session name (will be generated by runIsolated if not provided)
  const sessionName =
    options.session ||
    `${environment || 'start'}-${Date.now()}-${Math.random().toString(36).substring(2, 8)}`;

  // Determine the shell
  const isWindows = process.platform === 'win32';
  const shell = isWindows ? 'powershell.exe' : process.env.SHELL || '/bin/sh';

  // Collect isolation info lines for start block
  const extraLines = [];

  // Handle --isolated-user option: create a new user with same permissions
  let createdUser = null;

  if (options.user) {
    // Check for sudo access
    if (!hasSudoAccess()) {
      console.error(
        'Error: --isolated-user requires sudo access without password.'
      );
      console.error(
        'Configure NOPASSWD in sudoers or run with appropriate permissions.'
      );
      return finishCommand(1);
    }

    // Get current user groups to show what will be inherited
    const currentGroups = getCurrentUserGroups();
    const importantGroups = ['sudo', 'docker', 'wheel', 'admin'].filter((g) =>
      currentGroups.includes(g)
    );

    extraLines.push('[User Isolation] Creating new user...');
    if (importantGroups.length > 0) {
      extraLines.push(
        `[User Isolation] Inheriting groups: ${importantGroups.join(', ')}`
      );
    }

    // Create the isolated user
    const userResult = createIsolatedUser(options.userName);
    if (!userResult.success) {
      console.error(
        `Error: Failed to create isolated user: ${userResult.message}`
      );
      return finishCommand(1);
    }

    createdUser = userResult.username;
    extraLines.push(`[User Isolation] Created user: ${createdUser}`);
    if (userResult.groups && userResult.groups.length > 0) {
      extraLines.push(
        `[User Isolation] User groups: ${userResult.groups.join(', ')}`
      );
    }
    if (options.keepUser) {
      extraLines.push('[User Isolation] User will be kept after completion');
    }
  }

  // Add isolation info to extra lines (session name for reconnecting, see issue #67)
  if (environment) {
    extraLines.push(`[Isolation] Environment: ${environment}, Mode: ${mode}`);
    extraLines.push(`[Isolation] Session: ${sessionName}`);
  }
  if (effectiveImage) {
    extraLines.push(`[Isolation] Image: ${effectiveImage}`);
  }
  if (environment === 'docker' && options.envFiles?.length) {
    options.envFiles = options.envFiles.map((file) => path.resolve(file));
  }
  extraLines.push(...buildDockerRuntimeStatusLines(options));
  if (options.endpoint) {
    extraLines.push(`[Isolation] Endpoint: ${options.endpoint}`);
  }
  if (createdUser) {
    extraLines.push(`[Isolation] User: ${createdUser} (isolated)`);
  }
  if (useCommandStream) {
    extraLines.push('[Isolation] Using command-stream library');
  }

  // Create execution record for tracking with provided session ID
  let executionRecord = null;
  const store = getExecutionStore();
  if (store) {
    executionRecord = new ExecutionRecord({
      uuid: sessionId, // Use the provided session ID
      command: cmd,
      logPath: logFilePath,
      pid: process.pid,
      shell,
      workingDirectory: process.cwd(),
      options: {
        isolated: environment,
        isolationMode: mode,
        sessionName,
        image: effectiveImage,
        ...buildDockerRuntimeMetadata(options),
        endpoint: options.endpoint,
        user: options.user,
        keepAlive: options.keepAlive,
        autoRemoveDockerContainer: options.autoRemoveDockerContainer,
        alwaysCleanupContainer: options.alwaysCleanupContainer,
        keepContainer: options.keepContainer,
        keepContainerOnFail: options.keepContainerOnFail,
        useCommandStream,
      },
    });
    launchIdentity.applyLaunch(executionRecord, launch);
  }

  // Print start block with session ID and isolation info
  // For docker isolation, defer command printing to allow virtual commands (like docker pull) to be shown first
  const deferCommand = environment === 'docker';
  console.log(
    createStartBlock({
      sessionId,
      timestamp: startTime,
      command: buildDisplayCommand(cmd),
      extraLines,
      deferCommand,
    })
  );
  // Only print empty line when not deferring command (docker isolation handles its own spacing)
  if (!deferCommand) {
    console.log('');
  }

  // Save initial execution record and set global reference for signal cleanup
  if (executionRecord && store) {
    currentExecutionRecord = executionRecord;
    require('../lib/launch-owner').markLaunch(executionRecord);
    try {
      launchIdentity.claimLaunch(store, executionRecord, launch);
    } catch (err) {
      if (err instanceof launchIdentity.LaunchRefusedError) {
        console.error(`Error: ${err.message}`);
        currentExecutionRecord = null;
        return finishCommand(1);
      }
      console.error(
        JSON.stringify({
          code: 'LAUNCH_RESERVATION_FAILED',
          uuid: executionRecord.uuid,
          containerName: sessionName,
          error: err.message,
        })
      );
      currentExecutionRecord = null;
      return finishCommand(1);
    }
  }

  // Create log content
  let logContent = createLogHeader({
    command: cmd,
    environment: environment || 'direct',
    mode,
    sessionName,
    image: effectiveImage,
    user: createdUser,
    startTime,
  });

  // Add execution ID to log content
  if (executionRecord) {
    logContent = logContent.replace(
      '=== Start Command Log ===\n',
      `=== Start Command Log ===\nExecution ID: ${executionRecord.uuid}\n`
    );
  }

  launchIdentity.writeLaunchLog(
    logFilePath,
    logContent,
    launch,
    executionRecord
  );

  let result;

  if (environment) {
    // Run in isolation environment (screen, tmux, docker, ssh)
    // Note: Isolation environments currently use native spawn/execSync
    // Future: Add command-stream support with raw() function for multiplexers
    result = await runIsolated(environment, cmd, {
      ...options,
      session: sessionName,
      sessionId,
      attemptNumber: launch.attemptNumber,
      image: effectiveImage,
      endpoint: options.endpoint,
      detached: mode === 'detached',
      user: createdUser,
      keepAlive: options.keepAlive,
      autoRemoveDockerContainer: options.autoRemoveDockerContainer,
      alwaysCleanupContainer: options.alwaysCleanupContainer,
      keepContainer: options.keepContainer,
      keepContainerOnFail: options.keepContainerOnFail,
      ...buildDockerRuntimeMetadata(options),
      env: options.env,
      shell: options.shell,
      logPath: logFilePath,
      // Lets the detached completion watcher write the terminal state back
      // into this record once the container is gone (issue #170.1).
      executionId: executionRecord ? executionRecord.uuid : null,
    });
  } else if (createdUser) {
    // Run directly as the created user (no isolation environment)
    result = await runAsIsolatedUser(
      launchIdentity.isolatedUserCommand(cmd, sessionId, launch),
      createdUser
    );
  } else {
    // This shouldn't happen in isolation mode, but handle gracefully
    result = { success: false, message: 'No isolation configuration provided' };
  }

  // Get exit code
  const exitCode =
    result.exitCode !== undefined ? result.exitCode : result.success ? 0 : 1;
  const endTime = getTimestamp();

  // Print failure message to stderr so user sees why isolation failed (e.g. Docker not installed)
  if (!result.success && result.message) {
    console.error(`Error: ${result.message}`);
  }
  if (mode === 'detached' && result.success) {
    appendLogFile(logFilePath, `${result.message}\n`);
  } else {
    // Add result to log content
    appendLogFile(logFilePath, `${result.message}\n`);
    appendLogFile(logFilePath, createLogFooter(endTime, exitCode));
  }

  // Update execution record: detached keeps "executing" (resolved at query time)
  if (executionRecord && store) {
    executionRecord.options.launchPending = false;
    if (result.diagnostics) {
      executionRecord.cgroupMemory = result.diagnostics.cgroupMemory;
      executionRecord.options.exitEvidence = result.diagnostics.exitEvidence;
    }
    if (result.containerId) {
      executionRecord.options.containerId = result.containerId;
    }
    if (mode !== 'detached') {
      executionRecord.complete(exitCode, result.timedOut);
    }
    if (result.containerRemoved) {
      // The cleanup policy removed the container (issue #225).
      require('../lib/container-removal').markContainerRemoved(executionRecord);
    }
    try {
      store.save(
        mode === 'detached'
          ? reconcileFinalizedRecord(store, executionRecord)
          : executionRecord
      );
    } catch (err) {
      if (environment === 'docker' && mode === 'detached' && result.success) {
        console.error(
          require('../lib/launch-persistence').failLaunchedPersistence(
            store,
            executionRecord,
            require('../lib/execution-control').runCommand,
            err
          )
        );
        currentExecutionRecord = null;
        return finishCommand(1);
      }
      console.error(
        `[Tracking] Could not update execution record: ${err.message}`
      );
    }
    currentExecutionRecord = null;
  }

  // Cleanup: delete the created user if we created one (unless --keep-user)
  // This output goes to stdout but NOT inside the boxes - it's operational info
  if (createdUser && !options.keepUser) {
    console.log(`[User Isolation] Cleaning up user: ${createdUser}`);
    const deleteResult = deleteUser(createdUser, { removeHome: true });
    if (deleteResult.success) {
      console.log('[User Isolation] User deleted successfully');
    } else {
      console.log(`[User Isolation] Warning: ${deleteResult.message}`);
    }
    console.log('');
  } else if (createdUser && options.keepUser) {
    console.log(
      `[User Isolation] Keeping user: ${createdUser} (use 'sudo userdel -r ${createdUser}' to delete)`
    );
    console.log('');
  }

  // Print finish block with isolation metadata repeated
  // Add empty line before finish block for visual separation
  console.log('');
  const durationMs = Date.now() - startTimeMs;
  console.log(
    createFinishBlock({
      sessionId,
      timestamp: endTime,
      exitCode,
      logPath: logFilePath,
      durationMs,
      extraLines, // Pass extraLines for isolation metadata repetition in footer
    })
  );

  return finishCommand(exitCode);
}

/**
 * Run command directly (without isolation)
 *
 * Uses Bun.spawn when running on Bun for reliable event handling on macOS.
 * Falls back to node:child_process for Node.js compatibility.
 *
 * Issue #57: On macOS with Bun, node:child_process events may not fire reliably
 * before the event loop exits. Bun.spawn provides more reliable stream handling.
 *
 * @param {string} cmd - Command to execute
 * @param {string} sessionId - Session UUID for tracking
 */
async function runDirect(cmd, sessionId) {
  // Get the command name (first word of the actual command to execute)
  const commandName = getCommandName(cmd);

  // Determine the shell based on the platform
  const isWindows = process.platform === 'win32';
  const shell = isWindows ? 'powershell.exe' : process.env.SHELL || '/bin/sh';
  const shellArgs = isWindows ? ['-Command', cmd] : ['-c', cmd];

  // Setup logging (an appended attempt keeps the execution's log)
  const logFilePath = launch.logPath;

  let logContent = '';
  const startTime = getTimestamp();
  const startTimeMs = Date.now();

  // Get runtime information
  const runtime = typeof Bun !== 'undefined' ? 'Bun' : 'Node.js';
  const runtimeVersion =
    typeof Bun !== 'undefined' ? Bun.version : process.version;

  // Create execution record for tracking with provided session ID
  let executionRecord = null;
  const store = getExecutionStore();
  if (store) {
    executionRecord = new ExecutionRecord({
      uuid: sessionId, // Use the provided session ID
      command: cmd,
      logPath: logFilePath,
      shell,
      workingDirectory: process.cwd(),
      options: {
        substitutionMatched: substitutionResult?.matched || false,
        originalCommand: substitutionResult?.matched ? parsedCommand : null,
        runtime,
        runtimeVersion,
      },
    });
    launchIdentity.applyLaunch(executionRecord, launch);
    launchIdentity.claimDirectLaunch(store, executionRecord, launch, config);
    // Set global reference for signal cleanup
    currentExecutionRecord = executionRecord;
  }

  // Log header
  logContent += `=== Start Command Log ===\n`;
  logContent += `Timestamp: ${startTime}\n`;
  logContent += `Session ID: ${sessionId}\n`;
  if (substitutionResult && substitutionResult.matched) {
    logContent += `Original Input: ${parsedCommand}\n`;
    logContent += `Substituted Command: ${cmd}\n`;
    logContent += `Pattern Matched: ${substitutionResult.rule.pattern}\n`;
  } else {
    logContent += `Command: ${cmd}\n`;
  }
  logContent += `Shell: ${shell}\n`;
  logContent += `Platform: ${process.platform}\n`;
  logContent += `${runtime} Version: ${runtimeVersion}\n`;
  logContent += `Working Directory: ${process.cwd()}\n`;
  logContent += `${'='.repeat(50)}\n\n`;

  // Print start block with session ID
  const displayCommand =
    substitutionResult && substitutionResult.matched
      ? `${buildDisplayCommand(parsedCommand)} -> ${buildDisplayCommand(cmd)}`
      : buildDisplayCommand(cmd);
  console.log(
    createStartBlock({
      sessionId,
      timestamp: startTime,
      command: displayCommand,
    })
  );
  console.log('');

  // Completion callback
  const onComplete = async (exitCode, endTime, _logContent, durationMs) => {
    // Clear global reference since execution completed normally
    currentExecutionRecord = null;
    console.log('');
    console.log(
      createFinishBlock({
        sessionId,
        timestamp: endTime,
        exitCode,
        logPath: logFilePath,
        durationMs,
      })
    );
    if (exitCode !== 0) {
      await handleFailure(config, commandName, cmd, exitCode, logFilePath);
    }
    return finishCommand(exitCode);
  };

  // Error callback
  const onError = async (errorMessage, endTime, durationMs) => {
    // Clear global reference since execution completed (with error)
    currentExecutionRecord = null;
    console.error(`\n${errorMessage}`);
    console.log('');
    console.log(
      createFinishBlock({
        sessionId,
        timestamp: endTime,
        exitCode: 1,
        logPath: logFilePath,
        durationMs,
      })
    );
    await handleFailure(config, commandName, cmd, 1, logFilePath);
    return finishCommand(1);
  };

  // Use Bun.spawn when running on Bun for reliable event handling on macOS
  // Fall back to node:child_process for Node.js compatibility
  const spawnOptions = {
    shell,
    shellArgs,
    logFilePath,
    logContent: launchIdentity.launchLogContent(
      logContent,
      launch,
      executionRecord
    ),
    appendLog: launch.append,
    env: launchIdentity.directLaunchEnv(sessionId, launch),
    startTimeMs,
    executionRecord,
    store,
    config,
    onComplete,
    onError,
  };

  if (typeof Bun !== 'undefined') {
    await runWithBunSpawn(spawnOptions);
  } else {
    runWithNodeSpawn(spawnOptions);
  }
}

/**
 * Run command directly using command-stream library (experimental)
 * @param {string} cmd - Command to execute
 * @param {string} parsedCmd - Original parsed command
 * @param {object} subResult - Result from substitution engine
 * @param {string} sessionId - Session UUID for tracking
 */
async function runDirectWithCommandStream(
  cmd,
  parsedCmd,
  subResult,
  sessionId
) {
  // Lazy load command-stream
  const { getCommandStream, outputText } = require('../lib/command-stream');
  const { $, raw } = await getCommandStream();

  // Get the command name (first word of the actual command to execute)
  const commandName = getCommandName(cmd);

  // Determine the shell based on the platform
  const isWindows = process.platform === 'win32';
  const shell = isWindows ? 'powershell.exe' : process.env.SHELL || '/bin/sh';

  // Setup logging (an appended attempt keeps the execution's log)
  const logFilePath = launch.logPath;

  let logContent = '';
  const startTime = getTimestamp();
  const startTimeMs = Date.now();

  // Get runtime information
  const runtime = typeof Bun !== 'undefined' ? 'Bun' : 'Node.js';
  const runtimeVersion =
    typeof Bun !== 'undefined' ? Bun.version : process.version;

  // Create execution record for tracking with provided session ID
  let executionRecord = null;
  const store = getExecutionStore();
  if (store) {
    executionRecord = new ExecutionRecord({
      uuid: sessionId, // Use the provided session ID
      command: cmd,
      logPath: logFilePath,
      shell,
      workingDirectory: process.cwd(),
      options: {
        substitutionMatched: subResult?.matched || false,
        originalCommand: subResult?.matched ? parsedCmd : null,
        runtime,
        runtimeVersion,
        executionMode: 'command-stream',
      },
    });
    launchIdentity.applyLaunch(executionRecord, launch);
    launchIdentity.claimDirectLaunch(store, executionRecord, launch, config);
    // Set global reference for signal cleanup
    currentExecutionRecord = executionRecord;
  }

  // Log header
  logContent += `=== Start Command Log ===\n`;
  logContent += `Timestamp: ${startTime}\n`;
  logContent += `Session ID: ${sessionId}\n`;
  logContent += `Execution Mode: command-stream\n`;
  if (subResult && subResult.matched) {
    logContent += `Original Input: ${parsedCmd}\n`;
    logContent += `Substituted Command: ${cmd}\n`;
    logContent += `Pattern Matched: ${subResult.rule.pattern}\n`;
  } else {
    logContent += `Command: ${cmd}\n`;
  }
  logContent += `Shell: ${shell}\n`;
  logContent += `Platform: ${process.platform}\n`;
  logContent += `${runtime} Version: ${runtimeVersion}\n`;
  logContent += `Working Directory: ${process.cwd()}\n`;
  logContent += `${'='.repeat(50)}\n\n`;

  // Print start block with session ID
  const displayCmd =
    subResult && subResult.matched
      ? `${buildDisplayCommand(parsedCmd)} -> ${buildDisplayCommand(cmd)}`
      : buildDisplayCommand(cmd);
  console.log(
    createStartBlock({
      sessionId,
      timestamp: startTime,
      command: displayCmd,
    })
  );
  console.log('[command-stream] Using command-stream library');
  console.log('');

  // Execute the command using command-stream with real-time output
  // Using mirror: true to show output in real-time, capture: true to collect it
  // Using raw() to avoid auto-escaping that might interfere with complex shell commands
  const $cmd = $({
    mirror: true,
    capture: true,
    env: launchIdentity.directLaunchEnv(sessionId, launch),
  });

  let exitCode;
  try {
    launchIdentity.writeLaunchLog(
      logFilePath,
      logContent,
      launch,
      executionRecord
    );
    // Use raw() to pass the command without auto-escaping
    // This is important for complex commands with pipes, redirects, etc.
    const result = await $cmd`${raw(cmd)}`;
    exitCode = resolveChildExitCode(result.code);

    // Update PID if available from result
    if (executionRecord && result.pid) {
      executionRecord.pid = result.pid;
    }

    // Collect output for log
    const stdout = outputText(result.stdout);
    const stderr = outputText(result.stderr);
    if (stdout) {
      appendLogFile(logFilePath, stdout);
    }
    if (stderr) {
      appendLogFile(logFilePath, stderr);
    }
  } catch (err) {
    exitCode = err.code || 1;
    const errorMessage = `Error executing command: ${err.message}`;
    appendLogFile(logFilePath, `\n${errorMessage}\n`);
    console.error(`\n${errorMessage}`);
  }

  const endTime = getTimestamp();

  const logFooter = `\n${'='.repeat(50)}\nFinished: ${endTime}\nExit Code: ${exitCode}\n`;

  // Write log file
  try {
    appendLogFile(logFilePath, logFooter);
  } catch (err) {
    console.error(`\nWarning: Could not save log file: ${err.message}`);
  }

  // Update execution record as completed and clear global reference
  if (executionRecord && store) {
    executionRecord.complete(exitCode);
    try {
      store.save(executionRecord);
    } catch (err) {
      if (config.verbose) {
        console.error(
          `[Tracking] Warning: Could not update execution record: ${err.message}`
        );
      }
    }
    // Clear global reference since we've completed normally
    currentExecutionRecord = null;
  }

  // Print finish block
  const durationMs = Date.now() - startTimeMs;
  console.log('');
  console.log(
    createFinishBlock({
      sessionId,
      timestamp: endTime,
      exitCode,
      logPath: logFilePath,
      durationMs,
    })
  );

  // If command failed, try to auto-report
  if (exitCode !== 0) {
    await handleFailure(config, commandName, cmd, exitCode, logFilePath);
  }

  return finishCommand(exitCode);
}
