/**
 * Command-Stream Wrapper for start-command
 *
 * This module adapts command-stream to the CLI’s execution and output APIs.
 *
 * The command-stream library provides:
 * - Shell command execution with streaming support
 * - Synchronous and asynchronous execution modes
 * - Built-in virtual commands (echo, ls, pwd, cd, etc.)
 * - Real-time output capture
 */

import { resolveChildExitCode } from './exit-reason.js';
import { spawn, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

// Debug mode from environment
const DEBUG =
  process.env.START_DEBUG === '1' || process.env.START_DEBUG === 'true';

// Cached command-stream module
let commandStream = null;

/**
 * Get the command-stream module (lazy-loaded)
 * @returns {Promise<object>} The command-stream module
 */
async function getCommandStream() {
  if (!commandStream) {
    // Execution needs no compatibility layers, terminal renderers or REPL.
    commandStream = await import('command-stream/core');
  }
  return commandStream;
}

function canUseCommandStream(useCommandStream) {
  const trace = process.env.COMMAND_STREAM_TRACE;
  // The library traces constructor options before applying trace: false.
  // Isolation arguments and environment can contain private values.
  return (
    useCommandStream &&
    (trace === 'false' ||
      (trace !== 'true' && process.env.COMMAND_STREAM_VERBOSE !== 'true'))
  );
}

/** Launch an isolation client with its exact argument vector. */
async function launchIsolationClient(
  file,
  args,
  {
    useCommandStream,
    env,
    interactive = false,
    stdin = interactive ? 'inherit' : 'ignore',
  } = {}
) {
  if (!canUseCommandStream(useCommandStream)) {
    if (interactive) {
      return new Promise((resolve, reject) => {
        const child = spawn(file, args, { env, stdio: 'inherit' });
        child.once('error', reject);
        child.once('close', (code, signal) => {
          resolve(resolveChildExitCode(code, signal));
        });
      });
    }
    const result = spawnSync(file, args, {
      env,
      stdio: 'inherit',
    });
    if (result.error) {
      throw result.error;
    }
    return resolveChildExitCode(result.status, result.signal);
  }
  const { command, exec } = await getCommandStream();
  if (DEBUG && !import.meta.main) {
    console.error(`[command-stream] Launching ${file}`);
  }
  const options = {
    env,
    interactive,
    stdin,
    stdout: 'inherit',
    stderr: 'inherit',
    mirror: false,
    capture: false,
    trace: false,
  };
  // The asynchronous command-stream launcher checks all three descriptors
  // for a terminal. The synchronous exact-argv path can inherit redirected
  // descriptors without pumping or detaching them from the caller.
  const result =
    stdin === 'inherit' &&
    !(
      interactive &&
      process.stdin.isTTY &&
      process.stdout.isTTY &&
      process.stderr.isTTY
    )
      ? command(file, ...args).sync(options)
      : await exec(file, args, options);
  return resolveChildExitCode(result.code);
}

async function captureIsolationClient(file, args, { env, useCommandStream }) {
  if (!canUseCommandStream(useCommandStream)) {
    return spawnSync(file, args, {
      env,
      encoding: 'utf8',
      stdio: ['pipe', 'pipe', 'pipe'],
    });
  }
  const { exec } = await getCommandStream();
  if (DEBUG) {
    console.error(`[command-stream] Launching ${file}`);
  }
  const result = await exec(file, args, {
    env,
    stdin: 'ignore',
    mirror: false,
    capture: true,
    trace: false,
  });
  return {
    status: resolveChildExitCode(result.code),
    stdout: outputText(result.stdout),
    stderr: outputText(result.stderr),
  };
}

/** Execute inside a caller-owned PTY, with the three terminal FDs inherited. */
function multiplexerTerminalArgs(file, args, useCommandStream) {
  // The helper inherits the private PTY on all three descriptors. Report
  // launch selection here so the terminal cannot flush or render diagnostics.
  if (DEBUG && canUseCommandStream(useCommandStream)) {
    console.error(`[command-stream] Launching ${file}`);
  }
  return useCommandStream
    ? [process.execPath, fileURLToPath(import.meta.url), file, ...args]
    : [file, ...args];
}

if (import.meta.main) {
  const [, , file, ...args] = process.argv;
  process.exitCode = await launchIsolationClient(file, args, {
    useCommandStream: true,
    interactive: true,
  });
}

/**
 * Text of a completed command's stdout or stderr. Since command-stream 2.x
 * these are readable stream snapshots rather than strings, and an empty one
 * is still truthy (#253).
 *
 * @param {unknown} output - result.stdout or result.stderr
 * @returns {string}
 */
function outputText(output) {
  return output === undefined || output === null ? '' : String(output);
}

/**
 * Execute a shell command synchronously and return the result
 * Uses command-stream's $ function with .sync() for blocking execution.
 *
 * @param {string} command - The shell command to execute
 * @param {object} options - Options for command execution
 * @param {boolean} options.silent - If true, don't mirror output to console (default: true)
 * @param {boolean} options.captureOutput - If true, capture stdout/stderr (default: true)
 * @returns {Promise<{stdout: string, stderr: string, code: number}>} Command result
 */
async function execCommand(command, options = {}) {
  const { $ } = await getCommandStream();

  const silent = options.silent !== false;

  // Create a configured $ instance
  const $cmd = $({ mirror: !silent, capture: true });

  try {
    // Use sync() for synchronous execution
    const result = $cmd`${command}`.sync();

    return {
      stdout: outputText(result.stdout).trim(),
      stderr: outputText(result.stderr).trim(),
      code: resolveChildExitCode(result.code),
    };
  } catch (err) {
    if (DEBUG) {
      console.log(`[DEBUG] execCommand error: ${err.message}`);
    }
    return {
      stdout: '',
      stderr: err.message || '',
      code: 1,
    };
  }
}

/**
 * Execute a shell command asynchronously and return the result
 *
 * @param {string} command - The shell command to execute
 * @param {object} options - Options for command execution
 * @param {boolean} options.silent - If true, don't mirror output to console (default: true)
 * @param {boolean} options.captureOutput - If true, capture stdout/stderr (default: true)
 * @returns {Promise<{stdout: string, stderr: string, code: number}>} Command result
 */
async function execCommandAsync(command, options = {}) {
  const { $ } = await getCommandStream();

  const silent = options.silent !== false;

  // Create a configured $ instance
  const $cmd = $({ mirror: !silent, capture: true });

  try {
    const result = await $cmd`${command}`;

    return {
      stdout: outputText(result.stdout).trim(),
      stderr: outputText(result.stderr).trim(),
      code: resolveChildExitCode(result.code),
    };
  } catch (err) {
    if (DEBUG) {
      console.log(`[DEBUG] execCommandAsync error: ${err.message}`);
    }
    return {
      stdout: '',
      stderr: err.message || '',
      code: 1,
    };
  }
}

/**
 * Check if a command exists in the PATH
 *
 * @param {string} commandName - The command to check for
 * @returns {Promise<boolean>} True if the command exists
 */
async function commandExists(commandName) {
  const isWindows = process.platform === 'win32';
  const whichCmd = isWindows ? 'where' : 'which';

  const result = await execCommand(`${whichCmd} ${commandName}`);
  return result.code === 0;
}

/**
 * Get the path to a command
 *
 * @param {string} commandName - The command to find
 * @returns {Promise<string|null>} Path to the command or null if not found
 */
async function getCommandPath(commandName) {
  const isWindows = process.platform === 'win32';
  const whichCmd = isWindows ? 'where' : 'which';

  const result = await execCommand(`${whichCmd} ${commandName}`);
  if (result.code === 0 && result.stdout) {
    // On Windows, where returns multiple lines, take the first
    return result.stdout.split('\n')[0].trim();
  }
  return null;
}

/**
 * Get the version of a tool by running it with a version flag
 *
 * @param {string} toolName - Name of the tool
 * @param {string} versionFlag - Flag to get version (e.g., '--version', '-V')
 * @param {boolean} verbose - Whether to log verbose information
 * @returns {Promise<string|null>} Version string or null if not installed
 */
async function getToolVersion(toolName, versionFlag, verbose = false) {
  // First check if the tool exists
  const exists = await commandExists(toolName);
  if (!exists) {
    if (verbose) {
      console.log(`[verbose] ${toolName}: not found in PATH`);
    }
    return null;
  }

  // Get the version - command-stream handles the output capture
  const result = await execCommand(`${toolName} ${versionFlag}`);

  // Combine stdout and stderr since some tools output version to stderr
  const output = `${result.stdout}\n${result.stderr}`.trim();

  if (verbose) {
    console.log(
      `[verbose] ${toolName} ${versionFlag}: exit=${result.code}, output="${output.substring(0, 100)}"`
    );
  }

  if (!output) {
    return null;
  }

  // Return the first line of output
  const firstLine = output.split('\n')[0];
  return firstLine || null;
}

/**
 * Run a command with real-time output streaming
 * This returns a ProcessRunner that can be used for advanced control.
 *
 * @param {string} command - The shell command to execute
 * @param {object} options - Options for command execution
 * @param {boolean} options.mirror - If true, mirror output to console (default: true)
 * @param {boolean} options.capture - If true, capture output (default: true)
 * @param {string} options.stdin - Input to pass to the command
 * @param {string} options.cwd - Working directory
 * @param {object} options.env - Environment variables
 * @returns {Promise<ProcessRunner>} The process runner for the command
 */
async function runCommand(command, options = {}) {
  const { $ } = await getCommandStream();

  const $cmd = $({
    mirror: options.mirror !== false,
    capture: options.capture !== false,
    stdin: options.stdin,
    cwd: options.cwd,
    env: options.env,
  });

  // Return the process runner
  return $cmd`${command}`;
}

/**
 * Run a command with event handlers for stdout, stderr, and exit
 *
 * @param {string} command - The shell command to execute
 * @param {object} handlers - Event handlers
 * @param {function} handlers.onStdout - Called with stdout data chunks
 * @param {function} handlers.onStderr - Called with stderr data chunks
 * @param {function} handlers.onExit - Called when command exits with {code, stdout, stderr}
 * @param {object} options - Additional options
 * @param {boolean} options.mirror - If true, also mirror output to console
 * @returns {Promise<void>}
 */
async function runWithHandlers(command, handlers = {}, options = {}) {
  const { $ } = await getCommandStream();

  const { onStdout, onStderr, onExit } = handlers;

  const $cmd = $({
    mirror: options.mirror === true,
    capture: true,
  });

  const runner = $cmd`${command}`;

  // Set up event handlers
  if (onStdout) {
    runner.on('stdout', onStdout);
  }
  if (onStderr) {
    runner.on('stderr', onStderr);
  }
  if (onExit) {
    runner.on('end', onExit);
  }

  // Start the command
  runner.start();

  // Wait for completion
  return await runner;
}

export {
  getCommandStream,
  launchIsolationClient,
  captureIsolationClient,
  multiplexerTerminalArgs,
  outputText,
  execCommand,
  execCommandAsync,
  commandExists,
  getCommandPath,
  getToolVersion,
  runCommand,
  runWithHandlers,
};
