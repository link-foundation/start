/** Copy only a command script into a stopped container, never its writable layer. */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { shellQuote } from './isolation-log-utils.js';
import {
  isInteractiveShellCommand,
  isShellInvocationWithArgs,
  buildShellWithArgsCmdArgs,
  toShellWords,
} from './shell-utils.js';
import { getDockerCommand } from './docker-cleanup.js';
import { buildExecutionEnvExport } from './execution-env.js';

function commandHandoffPath(sessionName) {
  return `/.start-command-resume-${String(sessionName).replace(/[^A-Za-z0-9_.-]/g, '_')}`;
}

function buildCommandHandoffArgs(mainArgs, markerPath) {
  return [
    'sh',
    '-c',
    // `$p.env` refreshes the START_* variables a `docker start` cannot
    // change (issue #230) before either command runs.
    'p=$1; shift; if [ -f "$p.env" ]; then . "$p.env"; fi; if [ -f "$p" ]; then exec sh "$p"; fi; exec "$@"',
    'start-command-handoff',
    markerPath,
    ...mainArgs,
  ];
}

function buildCommandHandoffScript(command, options = {}) {
  if (
    !options.keepAlive &&
    (isInteractiveShellCommand(command) || isShellInvocationWithArgs(command))
  ) {
    const args = isShellInvocationWithArgs(command)
      ? buildShellWithArgsCmdArgs(command)
      : toShellWords(command);
    return `exec ${args.map(shellQuote).join(' ')}\n`;
  }
  if (!options.shell || options.shell === 'auto') {
    const effective = options.keepAlive
      ? `${command}; exec "$__START_COMMAND_HANDOFF_SHELL"`
      : command;
    return `__START_COMMAND_HANDOFF_SHELL=$(command -v bash || command -v zsh || command -v sh); export __START_COMMAND_HANDOFF_SHELL\ncase "$__START_COMMAND_HANDOFF_SHELL" in */bash|bash|*/zsh|zsh) exec "$__START_COMMAND_HANDOFF_SHELL" -i -c ${shellQuote(effective)};; *) exec "$__START_COMMAND_HANDOFF_SHELL" -c ${shellQuote(effective)};; esac\n`;
  }
  const shell = options.shell;
  const interactive = /(?:^|\/)(?:bash|zsh)$/.test(shell) ? ' -i' : '';
  const effective = options.keepAlive
    ? `${command}; exec ${shellQuote(shell)}`
    : command;
  return `exec ${shellQuote(shell)}${interactive} -c ${shellQuote(effective)}\n`;
}

function copyIntoContainer(containerName, target, content, runner) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'start-handoff-'));
  const file = path.join(dir, 'command');
  try {
    fs.writeFileSync(file, content, { mode: 0o644 });
    fs.chmodSync(file, 0o644);
    return runner(getDockerCommand(), [
      'cp',
      file,
      `${containerName}:${target}`,
    ]);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

function writeCommandHandoff(containerName, command, runner, options = {}) {
  return copyIntoContainer(
    containerName,
    commandHandoffPath(containerName),
    buildCommandHandoffScript(command, options),
    runner
  );
}

/**
 * Copy the START_* variables of the next attempt into a stopped container
 * that was created with the handoff selector (issue #230).
 * @param {string} containerName - Container name
 * @param {object} env - Variables from `buildExecutionEnv`
 * @param {Function} runner - Command runner
 * @returns {object} Runner result
 */
function writeExecutionEnvHandoff(containerName, env, runner) {
  const statement = buildExecutionEnvExport(env);
  return copyIntoContainer(
    containerName,
    `${commandHandoffPath(containerName)}.env`,
    statement ? `${statement}\n` : '',
    runner
  );
}

export {
  commandHandoffPath,
  buildCommandHandoffArgs,
  buildCommandHandoffScript,
  writeCommandHandoff,
  writeExecutionEnvHandoff,
};
