/**
 * Command Builder for Isolation Stacking
 *
 * Builds the command to execute at each isolation level,
 * including the recursive $ invocation for nested levels.
 */

const { formatSequence } = require('./sequence-parser');

/**
 * Build command for next isolation level
 * If more levels remain, builds a recursive $ command
 * If this is the last level, returns the actual command
 *
 * @param {object} options - Current wrapper options
 * @param {string} command - User command to execute
 * @returns {string} Command to execute at current level
 */
function buildNextLevelCommand(options, command) {
  // If no more isolation levels, execute actual command
  if (!options.isolatedStack || options.isolatedStack.length <= 1) {
    return command;
  }

  // Build recursive $ command for remaining levels
  const parts = ['$'];

  // Remaining isolation stack (skip first which is current level)
  const remainingStack = options.isolatedStack.slice(1);
  parts.push(`--isolated "${remainingStack.join(' ')}"`);

  // Shift option values and add if non-empty
  if (options.imageStack && options.imageStack.length > 1) {
    const remainingImages = options.imageStack.slice(1);
    const imageStr = formatSequence(remainingImages);
    if (imageStr && imageStr !== '_'.repeat(remainingImages.length)) {
      parts.push(`--image "${imageStr}"`);
    }
  }

  if (options.endpointStack && options.endpointStack.length > 1) {
    const remainingEndpoints = options.endpointStack.slice(1);
    const endpointStr = formatSequence(remainingEndpoints);
    if (endpointStr) {
      parts.push(`--endpoint "${endpointStr}"`);
    }
  }

  if (options.sessionStack && options.sessionStack.length > 1) {
    const remainingSessions = options.sessionStack.slice(1);
    const sessionStr = formatSequence(remainingSessions);
    if (sessionStr && sessionStr !== '_'.repeat(remainingSessions.length)) {
      parts.push(`--session "${sessionStr}"`);
    }
  }

  // Docker runtime options are flat (not per-level); forward them only when a
  // remaining level still uses docker so the nested $ invocation can apply them.
  if (remainingStack.includes('docker')) {
    for (const [key, flag] of [
      ['memory', '--memory'],
      ['memorySwap', '--memory-swap'],
      ['memoryReservation', '--memory-reservation'],
      ['cpus', '--cpus'],
      ['onKillResumeMemory', '--on-kill-resume-memory'],
    ]) {
      if (options[key] !== null && options[key] !== undefined) {
        parts.push(
          `${flag} ${require('./shell-utils').quoteShellArg(String(options[key]))}`
        );
      }
    }
    if (options.cpuPenaltyConfig) {
      parts.push('--cpu-penalty');
      for (const [key, flag] of [
        ['cpus', '--cpu-penalty-cpus'],
        ['trigger', '--cpu-penalty-trigger'],
        ['triggerWindowMs', '--cpu-penalty-trigger-window'],
        ['release', '--cpu-penalty-release'],
        ['releaseWindowMs', '--cpu-penalty-release-window'],
      ]) {
        parts.push(
          `${flag} ${options.cpuPenaltyConfig[key]}${key.endsWith('Ms') ? 'ms' : ''}`
        );
      }
    }
    if (options.onKillResume !== null && options.onKillResume !== undefined) {
      parts.push(`--on-kill-resume ${options.onKillResume}`);
    }
    if (
      options.onKillResumeDelay !== null &&
      options.onKillResumeDelay !== undefined
    ) {
      parts.push(`--on-kill-resume-delay ${options.onKillResumeDelay}`);
    }
    if (options.recoveryCommand) {
      parts.push(
        `--recovery-command ${require('./shell-utils').quoteShellArg(options.recoveryCommand)}`
      );
    }
    for (const volume of options.volumes || []) {
      parts.push(`--volume "${volume}"`);
    }
    for (const mount of options.mounts || []) {
      parts.push(`--mount "${mount}"`);
    }
    const { envNames, dockerSettingArgs } = require('./docker-runtime-args');
    const { quoteShellArg } = require('./shell-utils');
    for (const name of envNames(options.env)) {
      parts.push(`--env ${quoteShellArg(name)}`);
    }
    for (const arg of dockerSettingArgs(options, true)) {
      parts.push(quoteShellArg(arg));
    }
    for (const label of options.labels || []) {
      parts.push(`--label ${require('./shell-utils').quoteShellArg(label)}`);
    }
    if (options.privileged) {
      parts.push('--privileged');
    }
    if (options.init) {
      parts.push('--init');
    }
    if (options.stopTimeout !== null && options.stopTimeout !== undefined) {
      parts.push(`--stop-timeout ${options.stopTimeout}`);
    }
  }

  // Pass through global flags
  if (options.timeoutMs) {
    parts.push(`--timeout=${options.timeoutMs}ms`);
  }
  if (options.detached) {
    parts.push('--detached');
  }

  if (options.keepAlive) {
    parts.push('--keep-alive');
  }

  if (options.sessionId) {
    parts.push(`--session-id ${options.sessionId}`);
  }

  if (remainingStack.includes('docker')) {
    if (options.autoRemoveDockerContainer) {
      parts.push('--auto-remove-docker-container');
    }
    if (options.alwaysCleanupContainer) {
      parts.push('--always-cleanup-container');
    }
    if (options.keepContainer) {
      parts.push('--keep-container');
    }
    if (options.keepContainerOnFail) {
      parts.push('--keep-container-on-fail');
    }
  }

  if (options.shell && options.shell !== 'auto') {
    parts.push(`--shell ${options.shell}`);
  }

  // Separator and command
  parts.push('--');
  parts.push(command);

  return parts.join(' ');
}

/**
 * Escape a command for safe execution in a shell context
 * @param {string} cmd - Command to escape
 * @returns {string} Escaped command
 */
function escapeForShell(cmd) {
  // For now, simple escaping - could be enhanced
  return cmd.replace(/'/g, "'\\''");
}

/**
 * Check if we're at the last isolation level
 * @param {object} options - Wrapper options
 * @returns {boolean} True if this is the last level
 */
function isLastLevel(options) {
  return !options.isolatedStack || options.isolatedStack.length <= 1;
}

/**
 * Get current isolation backend from options
 * @param {object} options - Wrapper options
 * @returns {string|null} Current backend or null
 */
function getCurrentBackend(options) {
  if (options.isolatedStack && options.isolatedStack.length > 0) {
    return options.isolatedStack[0];
  }
  return options.isolated;
}

/**
 * Get option value for current level
 * @param {(string|null)[]} stack - Option value stack
 * @returns {string|null} Value for current level
 */
function getCurrentValue(stack) {
  if (Array.isArray(stack) && stack.length > 0) {
    return stack[0];
  }
  return null;
}

module.exports = {
  buildNextLevelCommand,
  escapeForShell,
  isLastLevel,
  getCurrentBackend,
  getCurrentValue,
};
