/** Screen-specific isolation helpers extracted from isolation.js */

import { execSync, spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { launchMultiplexer } from './command-stream.js';
import {
  ensureParentDirectory,
  getTempDir,
  wrapCommandWithLogFooter,
} from './isolation-log-utils.js';
import { toShellWords } from './shell-utils.js';
import {
  hasInteractiveTerminal,
  restoreTerminalFrame,
  saveTerminalSettings,
} from './interactive-terminal.js';

const setTimeout = globalThis.setTimeout;

// Debug mode from environment (START_DEBUG or START_VERBOSE).
// Evaluated as a function so that env vars set after module load (e.g., by --verbose flag) are respected.
function isDebug() {
  return (
    process.env.START_DEBUG === '1' ||
    process.env.START_DEBUG === 'true' ||
    process.env.START_VERBOSE === '1' ||
    process.env.START_VERBOSE === 'true'
  );
}

// Cache for screen version detection
let cachedScreenVersion = null;
let screenVersionChecked = false;

/**
 * Get the installed screen version
 * @returns {{major: number, minor: number, patch: number}|null} Version object or null if detection fails
 */
function getScreenVersion() {
  if (screenVersionChecked) {
    return cachedScreenVersion;
  }

  screenVersionChecked = true;

  try {
    const output = execSync('screen --version', {
      encoding: 'utf8',
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    // Match patterns like "4.09.01", "4.00.03", "4.5.1"
    const match = output.match(/(\d+)\.(\d+)\.(\d+)/);
    if (match) {
      cachedScreenVersion = {
        major: parseInt(match[1], 10),
        minor: parseInt(match[2], 10),
        patch: parseInt(match[3], 10),
      };

      if (isDebug()) {
        console.error(
          `[screen-isolation] Detected screen version: ${cachedScreenVersion.major}.${cachedScreenVersion.minor}.${cachedScreenVersion.patch}`
        );
      }

      return cachedScreenVersion;
    }
  } catch {
    if (isDebug()) {
      console.error('[screen-isolation] Could not detect screen version');
    }
  }

  return null;
}

/**
 * Check if screen supports the -Logfile option
 * The -Logfile option was introduced in GNU Screen 4.5.1
 * @returns {boolean} True if -Logfile is supported
 */
function supportsLogfileOption() {
  const version = getScreenVersion();
  if (!version) {
    // If we can't detect version, assume older version and use fallback
    return false;
  }

  // -Logfile was added in 4.5.1
  // Compare: version >= 4.5.1
  if (version.major > 4) {
    return true;
  }
  if (version.major < 4) {
    return false;
  }
  // major === 4
  if (version.minor > 5) {
    return true;
  }
  if (version.minor < 5) {
    return false;
  }
  // minor === 5
  return version.patch >= 1;
}

/**
 * Polls without the session in `screen -ls` and without an exit code before
 * the session counts as gone. `screen -dmS` can return before the session is
 * listed, so a missing session alone is no proof that the command finished;
 * its exit code is written just before the session ends.
 */
const SCREEN_UNLISTED_GRACE_POLLS = 20;

/**
 * Whether an attached screen run is over.
 * @param {boolean} listed - The session is in `screen -ls`
 * @param {boolean} exitCodeReady - The exit-code sidecar has content (or no
 *   sidecar is expected, as for a bare shell)
 * @param {number} unlistedPolls - Consecutive polls without the session
 * @returns {boolean}
 */
function isScreenRunFinished(listed, exitCodeReady, unlistedPolls) {
  return (
    !listed && (exitCodeReady || unlistedPolls >= SCREEN_UNLISTED_GRACE_POLLS)
  );
}

/**
 * Run command in GNU Screen using detached mode with log capture.
 *
 * Uses a unified approach combining the `-L` flag with screenrc directives:
 * - `-L` flag enables logging for the initial window (available on ALL screen versions)
 * - `logfile <path>` in screenrc sets the log file path (replaces `-Logfile` CLI option)
 * - `logfile flush 0` forces immediate flushing (no 10-second delay)
 * - `deflog on` enables logging for any additional windows
 *
 * Key insight: `deflog on` only applies to windows created AFTER screenrc processing,
 * but the default window is created BEFORE screenrc is processed. The `-L` flag is
 * needed to enable logging for that initial window. Without it, output is silently
 * lost on macOS screen 4.00.03 (issue #96).
 *
 * This replaces the previous version-dependent approach that used:
 * - `-L -Logfile` for screen >= 4.5.1 (native logging)
 * - `tee` fallback for screen < 4.5.1 (e.g., macOS bundled 4.0.3)
 *
 * The tee fallback had reliability issues on macOS because:
 * - tee's write buffers may not be flushed before the session ends
 * - The TOCTOU race between session detection and file read was hard to mitigate
 *
 * @param {string} command - Command to execute
 * @param {string} sessionName - Session name
 * @param {object} shellInfo - Shell info from getShell()
 * @param {string|null} user - Username to run command as (optional)
 * @param {Function} wrapCommandWithUser - Function to wrap command with user
 * @param {Function} isInteractiveShellCommand - Function to check if command is interactive shell
 * @param {string|null} logPath - Log file to append to (optional)
 * @param {object|null} env - Extra environment, e.g. START_* (optional)
 * @param {boolean} managedCompletion - A session deadline controls completion
 * @param {boolean} useCommandStream - Use command-stream for detached launches
 * @returns {Promise<{success: boolean, sessionName: string, message: string, output: string, exitCode: number}>}
 */
function runScreenWithLogCapture(
  command,
  sessionName,
  shellInfo,
  user = null,
  wrapCommandWithUser,
  isInteractiveShellCommand,
  logPath = null,
  env = null,
  managedCompletion = false,
  useCommandStream = false
) {
  const { shell, shellArg } = shellInfo;
  const interactive = hasInteractiveTerminal();
  const screenTempDir = getTempDir('isolation', 'screen');
  const logFile =
    logPath || path.join(screenTempDir, `screen-output-${sessionName}.log`);
  const shouldCleanupLogFile = !logPath;
  const exitCodeFile = path.join(
    screenTempDir,
    `screen-exit-${sessionName}.code`
  );
  ensureParentDirectory(logFile);
  const logStartOffset =
    logPath && fs.existsSync(logFile) ? fs.statSync(logFile).size : 0;

  return new Promise((resolve) => {
    try {
      // Wrap command with user switch if specified
      let effectiveCommand = wrapCommandWithUser(command, user);

      // Wrap command to capture exit code in a sidecar file.
      // We save $? after the command completes so we can report the real exit code
      // instead of always assuming 0 (previous behavior).
      const isBareShell = !interactive && isInteractiveShellCommand(command);
      if (!isBareShell) {
        effectiveCommand = `( ${effectiveCommand}\n); printf '%s\\n' $? > "${exitCodeFile}"`;
      }

      // Create temporary screenrc with logging configuration.
      // Combined with the -L flag (which enables logging for the initial window),
      // these directives work on ALL screen versions (including macOS 4.00.03):
      // - `logfile <path>` sets the output log path (replaces -Logfile CLI option)
      // - `logfile flush 0` forces immediate buffer flush (prevents output loss)
      // - `deflog on` enables logging for any subsequently created windows
      const screenrcFile = path.join(screenTempDir, `screenrc-${sessionName}`);
      const screenrcContent = [
        `logfile ${logFile}`,
        'logfile flush 0',
        'deflog on',
        ...(interactive ? ['altscreen on'] : []),
        '',
      ].join('\n');

      try {
        fs.writeFileSync(screenrcFile, screenrcContent);
      } catch (err) {
        if (isDebug()) {
          console.error(
            `[screen-isolation] Failed to create screenrc: ${err.message}`
          );
        }
        resolve({
          success: false,
          sessionName,
          message: `Failed to create screenrc for logging: ${err.message}`,
        });
        return;
      }

      // Build screen arguments:
      //   screen -dmS <session> -L -c <screenrc> <shell> -c '<command>'
      //
      // The -L flag explicitly enables logging for the initial window.
      // Without -L, `deflog on` in screenrc only applies to windows created
      // AFTER the screenrc is processed — but the default window is created
      // BEFORE screenrc processing. This caused output to be silently lost
      // on macOS screen 4.00.03 (issue #96).
      //
      // The -L flag is available on ALL screen versions (including 4.00.03).
      // Combined with `logfile <path>` in screenrc, -L logs to our custom path
      // instead of the default `screenlog.0`.
      const screenArgs = isBareShell
        ? [
            interactive ? '-US' : '-dmS',
            sessionName,
            '-L',
            '-c',
            screenrcFile,
            ...toShellWords(command),
          ]
        : [
            interactive ? '-US' : '-dmS',
            sessionName,
            '-L',
            '-c',
            screenrcFile,
            shell,
            shellArg,
            effectiveCommand,
          ];

      if (isDebug()) {
        console.error(
          `[screen-isolation] Running: screen ${screenArgs.join(' ')}`
        );
        console.error(`[screen-isolation] screenrc: ${screenrcContent.trim()}`);
        console.error(`[screen-isolation] Log file: ${logFile}`);
        console.error(`[screen-isolation] Exit code file: ${exitCodeFile}`);
      }

      // Helper to read log file output and write to stdout.
      // Uses multiple retries with increasing delays to handle the race condition
      // where the screen session disappears from `screen -ls` but the log file
      // hasn't been fully flushed yet (issue #96).
      const readAndDisplayOutput = (retryCount = 0) => {
        const MAX_RETRIES = 3;
        const RETRY_DELAYS = [50, 100, 200]; // ms

        let output = '';
        try {
          output = fs.readFileSync(logFile, 'utf8').slice(logStartOffset);
        } catch {
          // Log file might not exist if command produced no output
        }

        // If output is empty and we haven't exhausted retries, wait and retry.
        if (!output.trim() && retryCount < MAX_RETRIES) {
          const delay = RETRY_DELAYS[retryCount] || 200;
          if (isDebug()) {
            console.error(
              `[screen-isolation] Log file empty, retry ${retryCount + 1}/${MAX_RETRIES} after ${delay}ms`
            );
          }
          return new Promise((resolveRetry) => {
            setTimeout(() => {
              resolveRetry(readAndDisplayOutput(retryCount + 1));
            }, delay);
          });
        }

        if (isDebug() && !output.trim()) {
          console.error(
            `[screen-isolation] Log file still empty after ${MAX_RETRIES} retries`
          );
          // Check if log file exists at all
          try {
            const stats = fs.statSync(logFile);
            console.error(
              `[screen-isolation] Log file exists, size: ${stats.size} bytes`
            );
          } catch {
            console.error(`[screen-isolation] Log file does not exist`);
          }
        }

        // Display the output
        if (output.trim()) {
          process.stdout.write(output);
          // Add trailing newline if output doesn't end with one
          if (!output.endsWith('\n')) {
            process.stdout.write('\n');
          }
        }
        return Promise.resolve(output);
      };

      // Read exit code from sidecar file
      const readExitCode = (fallback = 0) => {
        if (isBareShell) {
          return fallback;
        }
        try {
          const content = fs.readFileSync(exitCodeFile, 'utf8').trim();
          const code = parseInt(content, 10);
          if (isDebug()) {
            console.error(`[screen-isolation] Captured exit code: ${code}`);
          }
          return isNaN(code) ? fallback : code;
        } catch {
          if (isDebug()) {
            console.error(
              `[screen-isolation] Could not read exit code file, defaulting to 0`
            );
          }
          return fallback;
        }
      };

      // Clean up temp files
      const cleanupTempFiles = () => {
        const filesToRemove = shouldCleanupLogFile
          ? [logFile, screenrcFile, exitCodeFile]
          : [screenrcFile, exitCodeFile];
        for (const f of filesToRemove) {
          try {
            fs.unlinkSync(f);
          } catch {
            // Ignore cleanup errors
          }
        }
      };

      const screenEnv = { ...process.env, ...env };
      if (interactive) {
        const restoreSettings = saveTerminalSettings();
        try {
          // Screen handles resize directly. Restore the caller's settings
          // independently of the client's terminal cleanup.
          const child = spawn('screen', screenArgs, {
            env: screenEnv,
            stdio: 'inherit',
          });
          process.once('exit', restoreSettings);
          let launchError;
          child.once('error', (error) => {
            launchError = error;
          });
          child.once('close', async (clientCode, signal) => {
            process.off('exit', restoreSettings);
            restoreSettings();
            if (!launchError) {
              await restoreTerminalFrame({
                path: logFile,
                start: logStartOffset,
              });
            }
            const signalNumber = os.constants.signals[signal];
            const exitCode = readExitCode(
              clientCode ?? (signalNumber ? 128 + signalNumber : 1)
            );
            cleanupTempFiles();
            resolve({
              success: exitCode === 0,
              sessionName,
              message:
                launchError?.message ||
                `Screen session "${sessionName}" exited with code ${exitCode}`,
              exitCode,
            });
          });
        } catch (error) {
          cleanupTempFiles();
          throw error;
        }
        return;
      }

      // Poll for session completion
      const checkInterval = 100; // ms
      const maxWait = 300000; // 5 minutes max
      let waited = 0;
      let unlistedPolls = 0;

      const exitCodeReady = () => {
        if (isBareShell) {
          return true;
        }
        try {
          return fs.readFileSync(exitCodeFile, 'utf8').trim() !== '';
        } catch {
          return false;
        }
      };

      const finish = () => {
        readAndDisplayOutput().then((output) => {
          const exitCode = readExitCode();
          cleanupTempFiles();
          resolve({
            success: exitCode === 0,
            sessionName,
            message: `Screen session "${sessionName}" exited with code ${exitCode}`,
            exitCode,
            output,
          });
        });
      };

      const checkCompletion = () => {
        let listed;
        try {
          // Check if session still exists
          listed = execSync('screen -ls', {
            encoding: 'utf8',
            stdio: ['pipe', 'pipe', 'pipe'],
          }).includes(sessionName);
        } catch {
          // screen -ls failed, session probably ended
          listed = false;
        }
        unlistedPolls = listed ? 0 : unlistedPolls + 1;
        if (isScreenRunFinished(listed, exitCodeReady(), unlistedPolls)) {
          finish();
          return;
        }

        waited += checkInterval;
        if (!managedCompletion && waited >= maxWait) {
          cleanupTempFiles();
          resolve({
            success: false,
            sessionName,
            message: `Screen session "${sessionName}" timed out after ${maxWait / 1000} seconds`,
            exitCode: 1,
          });
          return;
        }

        setTimeout(checkCompletion, checkInterval);
      };

      // Each detached GNU Screen server inherits START_* (issue #230).
      launchMultiplexer('screen', screenArgs, {
        useCommandStream,
        env: screenEnv,
      })
        .then((status) => {
          if (status !== 0) {
            throw new Error(`screen exited with code ${status}`);
          }
          setTimeout(checkCompletion, checkInterval);
        })
        .catch((error) => {
          cleanupTempFiles();
          resolve({
            success: false,
            sessionName,
            message: `Failed to run in screen: ${error.message}`,
          });
        });
    } catch (err) {
      resolve({
        success: false,
        sessionName,
        message: `Failed to run in screen: ${err.message}`,
      });
    }
  });
}

/**
 * Start a detached GNU Screen session with live command output appended to logPath.
 * The command itself prints the final footer through the terminal so screen writes it
 * after the command output in the same log stream.
 */
async function startDetachedScreenWithLogCapture(
  command,
  sessionName,
  shellInfo,
  options = {}
) {
  const { shell, shellArg } = shellInfo;
  const {
    user = null,
    keepAlive = false,
    logPath = null,
    wrapCommandWithUser,
    env = null,
    managedCompletion = false,
    useCommandStream = false,
  } = options;

  const screenTempDir = getTempDir('isolation', 'screen');
  const logFile =
    logPath || path.join(screenTempDir, `screen-output-${sessionName}.log`);
  ensureParentDirectory(logFile);

  const screenrcFile = path.join(screenTempDir, `screenrc-${sessionName}`);
  const screenrcContent = [
    `logfile ${logFile}`,
    'logfile flush 0',
    'deflog on',
    '',
  ].join('\n');

  try {
    fs.writeFileSync(screenrcFile, screenrcContent);
  } catch (err) {
    return {
      success: false,
      sessionName,
      message: `Failed to create screenrc for logging: ${err.message}`,
    };
  }

  const effectiveCommand = managedCompletion
    ? command
    : wrapCommandWithLogFooter(
        wrapCommandWithUser ? wrapCommandWithUser(command, user) : command,
        { shell, keepAlive }
      );
  const screenArgs = [
    '-dmS',
    sessionName,
    '-L',
    '-c',
    screenrcFile,
    shell,
    shellArg,
    effectiveCommand,
  ];

  if (isDebug()) {
    console.error(`[screen-isolation] Running: screen ${screenArgs.join(' ')}`);
    console.error(`[screen-isolation] screenrc: ${screenrcContent.trim()}`);
    console.error(`[screen-isolation] Log file: ${logFile}`);
  }

  try {
    const status = await launchMultiplexer('screen', screenArgs, {
      useCommandStream,
      env: { ...process.env, ...env },
    });
    if (status !== 0) {
      return {
        success: false,
        sessionName,
        message: `Failed to start screen session (exit code ${status})`,
      };
    }
  } catch (err) {
    return {
      success: false,
      sessionName,
      message: `Failed to run in screen: ${err.message}`,
    };
  }

  let message = `Command started in detached screen session: ${sessionName}`;
  if (keepAlive) {
    message += `\nSession will stay alive after command completes.`;
  } else {
    message += `\nSession will exit automatically after command completes.`;
  }
  message += `\nReattach with: screen -r ${sessionName}`;
  message += `\nLive log: ${logFile}`;

  return {
    success: true,
    sessionName,
    message,
  };
}

/** Reset screen version cache (useful for testing) */
function resetScreenVersionCache() {
  cachedScreenVersion = null;
  screenVersionChecked = false;
}

export {
  SCREEN_UNLISTED_GRACE_POLLS,
  getScreenVersion,
  isScreenRunFinished,
  supportsLogfileOption,
  runScreenWithLogCapture,
  startDetachedScreenWithLogCapture,
  resetScreenVersionCache,
};
