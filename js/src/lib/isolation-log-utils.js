/** Log utility functions for isolation runners */

const { spawn } = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { describeExitCode, resolveChildExitCode } = require('./exit-reason');
const {
  hasInteractiveTerminal,
  spawnInteractiveTerminal,
} = require('./interactive-terminal');

function getTempRoot() {
  return process.env.START_TEMP_ROOT || path.join(os.tmpdir(), 'start-command');
}

function ensureDirectory(dirPath) {
  fs.mkdirSync(dirPath, { recursive: true });
}

function ensureParentDirectory(filePath) {
  ensureDirectory(path.dirname(filePath));
}

/**
 * Generate timestamp for logging
 * @returns {string} ISO timestamp without 'T' and 'Z'
 */
function getTimestamp() {
  return new Date().toISOString().replace('T', ' ').replace('Z', '');
}

/**
 * Generate unique log filename
 * @param {string} environment - The isolation environment name
 * @returns {string} Log filename
 */
function generateLogFilename(environment) {
  const timestamp = Date.now();
  const random = Math.random().toString(36).substring(2, 8);
  return `start-command-${environment}-${timestamp}-${random}.log`;
}

/**
 * Create log content header
 * @param {object} params - Log parameters
 * @param {string} params.command - The command being executed
 * @param {string} params.environment - The isolation environment
 * @param {string} params.mode - attached or detached
 * @param {string} params.sessionName - Session/container name
 * @param {string} [params.image] - Docker image (for docker environment)
 * @param {string} [params.user] - User to run command as (optional)
 * @param {string} params.startTime - Start timestamp
 * @returns {string} Log header content
 */
function createLogHeader(params) {
  let content = `=== Start Command Log ===\n`;
  content += `Timestamp: ${params.startTime}\n`;
  content += `Command: ${params.command}\n`;
  content += `Environment: ${params.environment}\n`;
  content += `Mode: ${params.mode}\n`;
  content += `Session: ${params.sessionName}\n`;
  if (params.image) {
    content += `Image: ${params.image}\n`;
  }
  if (params.user) {
    content += `User: ${params.user}\n`;
  }
  content += `Platform: ${process.platform}\n`;
  content += `Node Version: ${process.version}\n`;
  content += `Working Directory: ${process.cwd()}\n`;
  content += `${'='.repeat(50)}\n\n`;
  return content;
}

/**
 * Create log content footer
 * @param {string} endTime - End timestamp
 * @param {number} exitCode - Exit code
 * @returns {string} Log footer content
 */
function createLogFooter(endTime, exitCode) {
  let content = `\n${'='.repeat(50)}\n`;
  content += `Finished: ${endTime}\n`;
  content += `Exit Code: ${exitCode}\n`;
  return content;
}

/**
 * Write log file
 * @param {string} logPath - Path to log file
 * @param {string} content - Log content
 * @returns {boolean} Success status
 */
function writeLogFile(logPath, content) {
  try {
    ensureParentDirectory(logPath);
    fs.writeFileSync(logPath, content, 'utf8');
    return true;
  } catch (err) {
    console.error(`\nWarning: Could not save log file: ${err.message}`);
    return false;
  }
}

/**
 * Append to a log file, creating its parent directory when needed.
 * @param {string} logPath - Path to log file
 * @param {string} content - Log content to append
 * @returns {boolean} Success status
 */
function appendLogFile(logPath, content) {
  try {
    ensureParentDirectory(logPath);
    fs.appendFileSync(logPath, content, 'utf8');
    return true;
  } catch (err) {
    console.error(`\nWarning: Could not append log file: ${err.message}`);
    return false;
  }
}

/**
 * Get log directory from environment or use system temp
 * @returns {string} Log directory path
 */
function getLogDir() {
  return process.env.START_LOG_DIR || path.join(getTempRoot(), 'logs');
}

/**
 * Get a start-command temporary directory for sidecar files.
 * @param {...string} segments - Optional path segments below the temp directory
 * @returns {string} Directory path
 */
function getTempDir(...segments) {
  const dir = path.join(getTempRoot(), 'tmp', ...segments);
  ensureDirectory(dir);
  return dir;
}

/**
 * Create log file path
 * @param {string} environment - The isolation environment
 * @param {string|null} executionId - Optional execution UUID/session ID
 * @returns {string} Full path to log file
 */
function createLogPath(environment, executionId = null) {
  const logDir = getLogDir();
  if (executionId) {
    return environment === 'direct'
      ? path.join(logDir, 'direct', `${executionId}.log`)
      : path.join(logDir, 'isolation', environment, `${executionId}.log`);
  }
  const logFilename = generateLogFilename(environment);
  return environment === 'direct'
    ? path.join(logDir, 'direct', logFilename)
    : path.join(logDir, 'isolation', environment, logFilename);
}

function shellQuote(value) {
  return `'${String(value).replace(/'/g, "'\\''")}'`;
}

function createShellLogFooterSnippet() {
  // UTC, to match `createLogFooter()` (which formats an ISO timestamp). Two
  // writers of the same `Finished:` line disagreeing on the timezone makes the
  // footer useless as a source for `endTime` (issue #170.2).
  const dateCommand =
    "date -u '+%Y-%m-%d %H:%M:%S.%3N' 2>/dev/null || date -u '+%Y-%m-%d %H:%M:%S'";
  return `printf '\\n==================================================\\nFinished: %s\\nExit Code: %s\\n' "$(${dateCommand})" "$__start_command_exit"`;
}

function wrapCommandWithLogFooter(command, options = {}) {
  const shell = options.shell || 'sh';
  const keepAlive = Boolean(options.keepAlive);
  const footer = createShellLogFooterSnippet();
  const afterFooter = keepAlive
    ? `exec ${shellQuote(shell)}`
    : 'exit "$__start_command_exit"';
  return `(${command}); __start_command_exit=$?; ${footer}; ${afterFooter}`;
}

/**
 * Run command as an isolated user (without isolation environment)
 * Uses sudo -u to switch users
 * @param {string} cmd - Command to execute
 * @param {string} username - User to run as
 * @returns {Promise<{success: boolean, message: string, exitCode: number}>}
 */
function runAsIsolatedUser(cmd, username) {
  return new Promise((resolve) => {
    const args = ['-n', '-u', username, 'sh', '-c', cmd];
    let child;
    try {
      child = hasInteractiveTerminal()
        ? spawnInteractiveTerminal('sudo', args)
        : spawn('sudo', args, { stdio: 'inherit' });
    } catch (error) {
      resolve({ success: false, message: error.message, exitCode: 1 });
      return;
    }

    child.on('exit', (code, signal) => {
      const exitCode = resolveChildExitCode(code, signal);
      resolve({
        success: exitCode === 0,
        message: signal
          ? `Command as user "${username}" was killed by ${signal} (exit code ${exitCode})`
          : `Command completed as user "${username}" with exit code ${exitCode}`,
        exitCode,
        signal: signal || null,
      });
    });

    child.on('error', (err) => {
      resolve({
        success: false,
        message: `Failed to run as user "${username}": ${err.message}`,
        exitCode: 1,
      });
    });
  });
}

/**
 * Number of trailing bytes scanned for the terminal log footer. The footer is
 * always appended at the very end of the log, so there is no reason to read
 * (potentially megabytes of) command output on every `--status` call.
 */
const LOG_TAIL_BYTES = 16 * 1024;

/**
 * Number of trailing bytes scanned for a fatal marker (issue #165).
 *
 * Wider than the footer window because a dying runtime keeps printing after the
 * marker: V8 emits a full native stack trace between `FATAL ERROR: Reached heap
 * limit ...` and the end of the log, which can push the marker several tens of
 * kilobytes away from EOF.
 */
const FATAL_MARKER_TAIL_BYTES = 64 * 1024;

/**
 * Read the last `bytes` bytes of a file as UTF-8 text.
 *
 * A partial first line is dropped: the slice can start in the middle of a line,
 * and that fragment must not be treated as the beginning of a line by the
 * anchored footer pattern.
 *
 * @param {string} logPath - Path to the log file
 * @param {number} [bytes] - Maximum number of trailing bytes to read
 * @returns {string|null} Tail content, or null when the file cannot be read
 */
function readLogTail(
  logPath,
  bytes = LOG_TAIL_BYTES,
  offset = 0,
  end = Infinity
) {
  let fd;
  try {
    fd = fs.openSync(logPath, 'r');
    const size = Math.min(fs.fstatSync(fd).size, end);
    const length = Math.min(Math.max(0, size - offset), bytes);
    const buffer = Buffer.alloc(length);
    fs.readSync(fd, buffer, 0, length, size - length);
    const tail = buffer.toString('utf8');
    if (size - length === offset || length === 0) {
      return tail;
    }
    const firstNewline = tail.indexOf('\n');
    return firstNewline === -1 ? '' : tail.slice(firstNewline + 1);
  } catch {
    return null;
  } finally {
    if (fd !== undefined) {
      try {
        fs.closeSync(fd);
      } catch {
        // ignore
      }
    }
  }
}

module.exports = {
  // Re-exported so the log writers and the status formatter share one decoder
  // for the `128 + n` signal convention (issue #171.4).
  describeExitCode,
  LOG_TAIL_BYTES,
  FATAL_MARKER_TAIL_BYTES,
  readLogTail,
  getTempRoot,
  ensureDirectory,
  ensureParentDirectory,
  getTimestamp,
  generateLogFilename,
  createLogHeader,
  createLogFooter,
  writeLogFile,
  appendLogFile,
  getLogDir,
  getTempDir,
  createLogPath,
  shellQuote,
  createShellLogFooterSnippet,
  wrapCommandWithLogFooter,
  runAsIsolatedUser,
};
