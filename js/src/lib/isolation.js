/** Isolation Runners for start-command (screen, tmux, docker, ssh) */

import { execSync, spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import fs from 'node:fs';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { generateSessionName } from './args-parser.js';
import {
  launchIsolationClient,
  multiplexerTerminalArgs,
} from './command-stream.js';
import {
  hasInteractiveTerminal,
  spawnInteractiveTerminal,
} from './interactive-terminal.js';
import {
  getScreenVersion,
  supportsLogfileOption,
  runScreenWithLogCapture,
  startDetachedScreenWithLogCapture,
  resetScreenVersionCache,
} from './screen-isolation.js';
import {
  appendLogFile,
  getTempDir,
  shellQuote,
  wrapCommandWithLogFooter,
  getTimestamp,
  generateLogFilename,
  createLogHeader,
  createLogFooter,
  writeLogFile,
  getLogDir,
  createLogPath,
  runAsIsolatedUser,
} from './isolation-log-utils.js';
import {
  isInteractiveShellCommand,
  isShellInvocationWithArgs,
  buildShellWithArgsCmdArgs,
  buildDisplayCommand,
  toShellWords,
} from './shell-utils.js';
import {
  dockerImageExists,
  dockerPullImage,
  getDefaultDockerImage,
  canRunLinuxDockerImages,
} from './docker-utils.js';
import {
  buildDockerRuntimeArgs,
  buildDockerRuntimeStatusLines,
  buildDockerRuntimeMetadata,
  relayDockerEnvironment,
  prepareNestedDockerEnvironment,
} from './docker-runtime-args.js';
import { runTerminalSupervisor, runTimedSsh } from './execution-deadline.js';
import { runInDocker as runInDockerContainer } from './docker-isolation.js';
import { buildNextLevelCommand } from './command-builder.js';
import * as identity from './execution-env.js';
import { resolveChildExitCode } from './exit-reason.js';

// Debug mode from environment
const DEBUG =
  process.env.START_DEBUG === '1' || process.env.START_DEBUG === 'true';

/**
 * Check if a command is available on the system
 * @param {string} command - Command to check
 * @returns {boolean} True if command is available
 */
function isCommandAvailable(command) {
  try {
    const isWindows = process.platform === 'win32';
    const checkCmd = isWindows ? 'where' : 'which';
    execSync(`${checkCmd} ${command}`, { stdio: ['pipe', 'pipe', 'pipe'] });
    return true;
  } catch {
    return false;
  }
}

/** Get the shell to use for command execution. */
function getShell() {
  const isWindows = process.platform === 'win32';
  const shell = isWindows ? 'cmd.exe' : process.env.SHELL || '/bin/sh';
  const shellArg = isWindows ? '/c' : '-c';
  return { shell, shellArg };
}

/**
 * Detect the best available shell in an isolation environment (docker/ssh)
 * Tries shells in order: bash, zsh, sh
 * @param {'docker'|'ssh'} environment - Isolation environment type
 * @param {object} options - Options for the isolation environment
 * @param {string} [shellPreference='auto'] - Shell preference: 'auto', 'bash', 'zsh', 'sh'
 * @returns {string} Shell path to use
 */
function detectShellInEnvironment(
  environment,
  options,
  shellPreference = 'auto'
) {
  // If a specific shell is requested (not auto), use it directly
  if (shellPreference && shellPreference !== 'auto') {
    if (DEBUG) {
      console.log(`[DEBUG] Using forced shell: ${shellPreference}`);
    }
    return shellPreference;
  }

  // In auto mode, try shells in order of preference
  const shellsToTry = ['bash', 'zsh', 'sh'];

  if (environment === 'docker') {
    const image = options.image;
    if (!image) {
      return 'sh';
    }

    for (const shell of shellsToTry) {
      try {
        const result = spawnSync(
          'docker',
          ['run', '--rm', image, 'sh', '-c', `command -v ${shell}`],
          { encoding: 'utf8', stdio: ['pipe', 'pipe', 'pipe'] }
        );
        if (result.status === 0 && result.stdout.trim()) {
          if (DEBUG) {
            console.log(
              `[DEBUG] Detected shell in docker image ${image}: ${result.stdout.trim()}`
            );
          }
          return result.stdout.trim();
        }
      } catch {
        // ignore; try next shell
      }
    }

    if (DEBUG) {
      console.log(
        `[DEBUG] Could not detect shell in docker image ${image}, falling back to sh`
      );
    }
    return 'sh';
  }

  if (environment === 'ssh') {
    const endpoint = options.endpoint;
    if (!endpoint) {
      return 'sh';
    }

    try {
      // Run a single SSH command to check for available shells in order
      const checkCmd = shellsToTry.map((s) => `command -v ${s}`).join(' || ');
      const result = spawnSync('ssh', [endpoint, checkCmd], {
        encoding: 'utf8',
        stdio: ['pipe', 'pipe', 'pipe'],
      });
      if (result.status === 0 && result.stdout.trim()) {
        const detected = result.stdout.trim();
        if (DEBUG) {
          console.log(
            `[DEBUG] Detected shell on SSH host ${endpoint}: ${detected}`
          );
        }
        return detected;
      }
    } catch {
      // Fall through to default
    }

    if (DEBUG) {
      console.log(
        `[DEBUG] Could not detect shell on SSH host ${endpoint}, falling back to sh`
      );
    }
    return 'sh';
  }

  return 'sh';
}

/** Returns "-i" for bash/zsh (enables .bashrc sourcing), null otherwise. */
function getShellInteractiveFlag(shellPath) {
  const shellName = shellPath.split('/').pop();
  return shellName === 'bash' || shellName === 'zsh' ? '-i' : null;
}

/** Returns true if the current process has a TTY attached. */
function hasTTY() {
  return Boolean(process.stdin.isTTY && process.stdout.isTTY);
}

/** Wraps command with sudo -u if user is specified; returns command unchanged otherwise. */
function wrapCommandWithUser(command, user) {
  if (!user) {
    return command;
  }
  // sudo -n: non-interactive (fails if password required); -u: run as user
  return `sudo -n -u ${user} sh -c '${command.replace(/'/g, "'\\''")}'`;
}

/**
 * Run command in GNU Screen
 * @param {string} command - Command to execute
 * @param {object} options - Options (session, detached, user, keepAlive)
 * @returns {Promise<{success: boolean, sessionName: string, message: string}>}
 */
async function runInScreen(command, options = {}) {
  if (options.timeoutMs || (options.cleanupUser && options.user)) {
    const deadline = options.timeoutMs
      ? `export START_TIMEOUT_SECONDS=${options.timeoutMs / 1000}; `
      : '';
    return runTerminalSupervisor(
      'screen',
      options.user
        ? wrapCommandWithUser(`${deadline}${command}`, options.user)
        : command,
      { ...options, terminalShell: getShell().shell },
      (timedCommand) =>
        runInScreen(timedCommand, {
          ...options,
          timeoutMs: null,
          user: null,
          managedCompletion: true,
        })
    );
  }
  if (!isCommandAvailable('screen')) {
    return Promise.resolve({
      success: false,
      sessionName: null,
      message:
        'screen is not installed. Install it with: sudo apt-get install screen (Debian/Ubuntu) or brew install screen (macOS)',
    });
  }

  const sessionName = options.session || generateSessionName('screen');
  const shellInfo = getShell();

  try {
    if (options.detached) {
      return await startDetachedScreenWithLogCapture(
        command,
        sessionName,
        shellInfo,
        {
          user: options.user,
          keepAlive: options.keepAlive,
          logPath: options.logPath,
          wrapCommandWithUser,
          env: options.executionEnv,
          managedCompletion: options.managedCompletion,
          useCommandStream: options.useCommandStream,
        }
      );
    } else {
      return runScreenWithLogCapture(
        command,
        sessionName,
        shellInfo,
        options.user,
        wrapCommandWithUser,
        isInteractiveShellCommand,
        options.logPath,
        options.executionEnv,
        options.managedCompletion,
        options.useCommandStream
      );
    }
  } catch (err) {
    return Promise.resolve({
      success: false,
      sessionName,
      message: `Failed to run in screen: ${err.message}`,
    });
  }
}

function prepareDetachedTmuxSession(sessionName) {
  // Create an idle pane first so a lost launch acknowledgement can be retried
  // without running the application twice. The placeholder also expires if
  // this process cannot finish setting up the pane.
  const args = ['new-session', '-d', '-s', sessionName, 'sleep', '30'];
  const options = { encoding: 'utf8', stdio: ['inherit', 'inherit', 'pipe'] };
  let result = spawnSync('tmux', args, options);
  if (
    result.status === 1 &&
    result.stderr?.trim() === 'server exited unexpectedly'
  ) {
    if (DEBUG) {
      console.error('[DEBUG] Retrying tmux session creation after server exit');
    }
    result = spawnSync('tmux', args, options);
  }
  if (result.stderr) {
    process.stderr.write(result.stderr);
  }
  if (result.status !== 0) {
    throw (
      result.error ||
      new Error(result.stderr?.trim() || 'tmux could not create the session')
    );
  }
}

async function runTmuxWithoutTerminal(
  command,
  session,
  { logPath, useCommandStream }
) {
  const state = fs.mkdtempSync(
    path.join(getTempDir('isolation', 'tmux'), 'exit-')
  );
  const code = path.join(state, 'code');
  const drained = path.join(state, 'drained');
  const log = logPath || path.join(state, 'output');
  const target = `=${session}:`;
  const pipe = `cat >> ${shellQuote(log)}; : > ${shellQuote(drained)}`;
  const pane = `( ${command}\n); printf '%s\\n' $? > ${shellQuote(code)}`;
  try {
    fs.closeSync(fs.openSync(log, 'a'));
    const start = fs.statSync(log).size;
    prepareDetachedTmuxSession(session);
    try {
      const status = await launchIsolationClient(
        'tmux',
        [
          'set-option',
          '-w',
          '-t',
          target,
          'remain-on-exit',
          'off',
          ';',
          'pipe-pane',
          '-t',
          target,
          pipe,
          ';',
          'respawn-pane',
          '-k',
          '-t',
          target,
          'sh',
          '-c',
          pane,
        ],
        { useCommandStream }
      );
      if (status !== 0) {
        throw new Error(`tmux could not start the pane (exit code ${status})`);
      }
    } catch (error) {
      spawnSync('tmux', ['kill-session', '-t', `=${session}`], {
        stdio: 'ignore',
      });
      throw error;
    }

    while (
      spawnSync('tmux', ['has-session', '-t', `=${session}`], {
        stdio: 'ignore',
      }).status === 0
    ) {
      await delay(100);
    }
    // tmux can remove the pane while pipe-pane is still writing its last bytes.
    for (let poll = 0; poll < 100 && !fs.existsSync(drained); poll++) {
      await delay(10);
    }
    for await (const chunk of fs.createReadStream(log, { start })) {
      if (!process.stdout.write(chunk)) {
        await once(process.stdout, 'drain');
      }
    }
    if (!fs.existsSync(code)) {
      return 1;
    }
    const status = Number.parseInt(fs.readFileSync(code, 'utf8'), 10);
    return Number.isNaN(status) ? 1 : status;
  } finally {
    fs.rmSync(state, { recursive: true, force: true });
  }
}

/**
 * Run command in tmux
 * @param {string} command - Command to execute
 * @param {object} options - Options (session, detached, user, keepAlive)
 * @returns {Promise<{success: boolean, sessionName: string, message: string}>}
 */
async function runInTmux(command, options = {}) {
  if (options.timeoutMs || (options.cleanupUser && options.user)) {
    const deadline = options.timeoutMs
      ? `export START_TIMEOUT_SECONDS=${options.timeoutMs / 1000}; `
      : '';
    return runTerminalSupervisor(
      'tmux',
      options.user
        ? wrapCommandWithUser(`${deadline}${command}`, options.user)
        : command,
      { ...options, terminalShell: getShell().shell },
      (timedCommand) =>
        runInTmux(timedCommand, {
          ...options,
          timeoutMs: null,
          user: null,
          managedCompletion: true,
        })
    );
  }
  if (!isCommandAvailable('tmux')) {
    return Promise.resolve({
      success: false,
      sessionName: null,
      message:
        'tmux is not installed. Install it with: sudo apt-get install tmux (Debian/Ubuntu) or brew install tmux (macOS)',
    });
  }

  const sessionName = options.session || generateSessionName('tmux');
  const { shell, shellArg } = getShell();

  // Wrap command with user switch if specified
  const effectiveCommand = wrapCommandWithUser(command, options.user);

  try {
    if (options.detached) {
      if (DEBUG) {
        console.log(
          `[DEBUG] Preparing detached tmux session "${sessionName}" for "${effectiveCommand}"`
        );
        console.log(`[DEBUG] keepAlive: ${options.keepAlive || false}`);
      }

      prepareDetachedTmuxSession(sessionName);
      const target = `=${sessionName}:`;
      const launch = ['respawn-pane', '-k', '-t', target];
      try {
        if (options.logPath) {
          const loggedCommand = options.managedCompletion
            ? `exec ${effectiveCommand}`
            : wrapCommandWithLogFooter(effectiveCommand, {
                shell,
                keepAlive: options.keepAlive,
              });
          // Keep the logger setup and application launch in the same tmux queue.
          launch.unshift(
            'pipe-pane',
            '-t',
            target,
            '-o',
            `cat >> ${shellQuote(options.logPath)}`,
            ';'
          );
          launch.push(shell, shellArg, loggedCommand);
        } else {
          launch.push(
            options.keepAlive && !options.managedCompletion
              ? `${effectiveCommand}; exec ${shellQuote(shell)}`
              : effectiveCommand
          );
        }
        const status = await launchIsolationClient('tmux', launch, {
          useCommandStream: options.useCommandStream,
        });
        if (status !== 0) {
          throw new Error(
            `tmux could not start the pane (exit code ${status})`
          );
        }
      } catch (error) {
        spawnSync('tmux', ['kill-session', '-t', `=${sessionName}`], {
          stdio: 'ignore',
        });
        throw error;
      }

      let message = `Command started in detached tmux session: ${sessionName}`;
      if (options.keepAlive) {
        message += `\nSession will stay alive after command completes.`;
      } else {
        message += `\nSession will exit automatically after command completes.`;
      }
      message += `\nReattach with: tmux attach -t ${sessionName}`;

      return Promise.resolve({
        success: true,
        sessionName,
        message,
      });
    } else {
      if (DEBUG) {
        console.log(
          `[DEBUG] Running: tmux new-session -s "${sessionName}" "${effectiveCommand}"`
        );
      }

      if (!hasInteractiveTerminal()) {
        return runTmuxWithoutTerminal(
          effectiveCommand,
          sessionName,
          options
        ).then(
          (code) => ({
            success: code === 0,
            sessionName,
            message: `Tmux session "${sessionName}" exited with code ${code}`,
            exitCode: code,
          }),
          (err) => ({
            success: false,
            sessionName,
            message: `Failed to run in tmux: ${err.message}`,
          })
        );
      }
      const exitDir = fs.mkdtempSync(
        path.join(getTempDir('isolation', 'tmux'), 'exit-')
      );
      const exitFile = path.join(exitDir, 'code');
      const drainedFile = path.join(exitDir, 'drained');
      const paneLog = options.logPath || path.join(exitDir, 'output');
      let child;
      try {
        const offset =
          paneLog && fs.existsSync(paneLog) ? fs.statSync(paneLog).size : 0;
        const paneCommand =
          `tmux set-option status off; tmux pipe-pane ${shellQuote(`cat >> ${shellQuote(paneLog)}; : > ${shellQuote(drainedFile)}`)}; ` +
          `( ${effectiveCommand}\n); printf '%s\\n' $? > ${shellQuote(exitFile)}`;
        const [file, ...args] = multiplexerTerminalArgs(
          'tmux',
          ['new-session', '-s', sessionName, paneCommand],
          options.useCommandStream
        );
        child = await spawnInteractiveTerminal(file, args, {
          frameLog: {
            path: paneLog,
            start: offset,
            pipeCompletion: { exitFile, drainedFile },
          },
        });
      } catch (error) {
        fs.rmSync(exitDir, { recursive: true, force: true });
        throw error;
      }

      return new Promise((resolve) => {
        child.on('exit', (clientCode) => {
          let code = clientCode;
          try {
            const status = Number.parseInt(
              fs.readFileSync(exitFile, 'utf8'),
              10
            );
            if (!Number.isNaN(status)) {
              code = status;
            }
          } catch {
            // The client may have detached while the pane was still running.
          } finally {
            fs.rmSync(exitDir, { recursive: true, force: true });
          }
          resolve({
            success: code === 0,
            sessionName,
            message: `Tmux session "${sessionName}" exited with code ${code}`,
            exitCode: code,
          });
        });

        child.on('error', (err) => {
          resolve({
            success: false,
            sessionName,
            message: `Failed to start tmux: ${err.message}`,
          });
        });
      });
    }
  } catch (err) {
    return Promise.resolve({
      success: false,
      sessionName,
      message: `Failed to run in tmux: ${err.message}`,
    });
  }
}

/**
 * Run command over SSH on a remote server
 * @param {string} command - Command to execute
 * @param {object} options - Options (endpoint, session, detached)
 * @returns {Promise<{success: boolean, sessionName: string, message: string}>}
 */
async function runInSsh(command, options = {}) {
  if (!isCommandAvailable('ssh')) {
    return Promise.resolve({
      success: false,
      sessionName: null,
      message:
        'ssh is not installed. Install it with: sudo apt-get install openssh-client (Debian/Ubuntu) or brew install openssh (macOS)',
    });
  }

  if (!options.endpoint) {
    return Promise.resolve({
      success: false,
      sessionName: null,
      message:
        'SSH isolation requires --endpoint option to specify the remote server (e.g., user@host)',
    });
  }

  const sessionName = options.session || generateSessionName('ssh');
  const sshTarget = options.endpoint;
  const sendEnv = (options.nestedDockerEnvNames || []).flatMap((name) => [
    '-o',
    `SendEnv=${name}`,
  ]);

  const shellToUse = detectShellInEnvironment('ssh', options, options.shell);
  // In auto mode, SSH login shells already source startup files (.bashrc etc.);
  // only wrap with an explicit shell when user requests one.
  const useExplicitShell =
    options.shell && options.shell !== 'auto' ? shellToUse : null;
  const shellInteractiveFlag = useExplicitShell
    ? getShellInteractiveFlag(useExplicitShell)
    : null;

  try {
    if (options.timeoutMs) {
      return runTimedSsh(command, options, {
        sessionName,
        sshTarget,
        sendEnv,
        shell: useExplicitShell || shellToUse,
        interactive: Boolean(shellInteractiveFlag),
      });
    }
    if (options.detached) {
      const remoteShell = useExplicitShell || shellToUse;
      const shellInvocation = shellInteractiveFlag
        ? `${remoteShell} ${shellInteractiveFlag}`
        : remoteShell;
      const logDirectory = '/tmp/start-command/logs/isolation/ssh';
      const remoteLog = shellQuote(`${logDirectory}/${sessionName}.log`);
      const launch = isInteractiveShellCommand(command)
        ? command
        : `${shellInvocation} -c ${shellQuote(command)}`;
      // Prepare the log synchronously so SSH can report a failed launch.
      const remoteCommand = `mkdir -p ${logDirectory} && { nohup ${launch} & } </dev/null > ${remoteLog} 2>&1`;
      const sshArgs = [...sendEnv, sshTarget, remoteCommand];

      if (DEBUG) {
        console.log(`[DEBUG] Running: ssh ${sshArgs.join(' ')}`);
        console.log(`[DEBUG] shell: ${shellInvocation}`);
      }

      const exitCode = await launchIsolationClient('ssh', sshArgs, {
        useCommandStream: options.useCommandStream,
        interactive: Boolean(options.useCommandStream && process.stdin.isTTY),
        stdin: 'inherit',
        env: options.nestedDockerEnv,
      });
      if (exitCode !== 0) {
        return {
          success: false,
          sessionName,
          message: `Failed to start detached SSH session on ${sshTarget} (exit ${exitCode})`,
          exitCode,
        };
      }

      return Promise.resolve({
        success: true,
        sessionName,
        message: `Command started in detached SSH session on ${sshTarget}\nSession: ${sessionName}\nView logs: ssh ${sshTarget} "tail -f /tmp/start-command/logs/isolation/ssh/${sessionName}.log"`,
      });
    } else {
      const extraFlags = shellInteractiveFlag ? [shellInteractiveFlag] : [];
      const remoteArgs = isInteractiveShellCommand(command)
        ? [sshTarget, ...toShellWords(command)]
        : useExplicitShell
          ? [sshTarget, useExplicitShell, ...extraFlags, '-c', command]
          : [sshTarget, command];
      const interactive = hasInteractiveTerminal();
      const sshArgs = [
        ...(interactive ? ['-t'] : []),
        ...sendEnv,
        ...remoteArgs,
      ];

      if (DEBUG) {
        console.log(`[DEBUG] Running: ssh ${sshArgs.join(' ')}`);
        console.log(`[DEBUG] shell: ${shellToUse}`);
      }

      const result = (exitCode) => ({
        success: exitCode === 0,
        sessionName,
        message: `SSH session "${sessionName}" on ${sshTarget} exited with code ${exitCode}`,
        exitCode,
      });
      if (options.useCommandStream && !interactive) {
        const exitCode = await launchIsolationClient('ssh', sshArgs, {
          useCommandStream: true,
          stdin: 'inherit',
          env: options.nestedDockerEnv,
        });
        return result(exitCode);
      }

      const child = interactive
        ? await spawnInteractiveTerminal('ssh', sshArgs, {
            env: options.nestedDockerEnv,
            logPath: options.logPath,
          })
        : spawn('ssh', sshArgs, {
            stdio: 'inherit',
            env: options.nestedDockerEnv,
          });

      return new Promise((resolve) => {
        child.on('exit', (code, signal) => {
          resolve(result(resolveChildExitCode(code, signal)));
        });

        child.on('error', (err) => {
          resolve({
            success: false,
            sessionName,
            message: `Failed to start SSH: ${err.message}`,
          });
        });
      });
    }
  } catch (err) {
    return Promise.resolve({
      success: false,
      sessionName,
      message: `Failed to run over SSH: ${err.message}`,
    });
  }
}

function runInDocker(command, options) {
  return runInDockerContainer(command, options);
}

/**
 * Run command in the specified isolation environment
 * Supports stacked isolation where each level calls $ with remaining levels
 * @param {string} backend - Isolation environment (screen, tmux, docker, ssh)
 * @param {string} command - Command to execute
 * @param {object} options - Options
 * @returns {Promise<{success: boolean, message: string}>}
 */
function runIsolated(backend, command, options = {}) {
  // If stacked isolation, build the command for next level
  let effectiveCommand = command;

  if (options.isolatedStack && options.isolatedStack.length > 1) {
    effectiveCommand = buildNextLevelCommand(options, command);

    if (DEBUG) {
      console.log(
        `[DEBUG] Stacked isolation - level command: ${effectiveCommand}`
      );
    }
  }

  // Get current level option values
  const currentOptions = {
    ...options,
    // Use current level values from stacks
    image: options.imageStack ? options.imageStack[0] : options.image,
    endpoint: options.endpointStack
      ? options.endpointStack[0]
      : options.endpoint,
    session: options.sessionStack?.[0] ?? options.session,
    logPath: options.logPath,
  };
  // START_* identity (issue #230): docker passes it with `-e`; a bare screen
  // shell inherits the spawn env; everything else gets an `export` prefix.

  currentOptions.executionEnv =
    identity.executionEnvFromOptions(currentOptions);
  if (
    backend !== 'docker' &&
    !(backend === 'screen' && isInteractiveShellCommand(effectiveCommand))
  ) {
    effectiveCommand = identity.prefixWithExecutionEnv(
      effectiveCommand,
      currentOptions.executionEnv
    );
  }

  const relay =
    backend !== 'docker' &&
    options.isolatedStack?.includes('docker') &&
    options.env?.length
      ? relayDockerEnvironment(options.env)
      : null;
  if (relay) {
    currentOptions.nestedDockerEnv = { ...process.env, ...relay };
    currentOptions.nestedDockerEnvNames = Object.keys(relay);
  }
  switch (backend) {
    case 'screen':
      currentOptions.executionEnv = {
        ...relay,
        ...currentOptions.executionEnv,
      };
      return runInScreen(effectiveCommand, currentOptions);
    case 'tmux':
      if (relay) {
        const prepared = prepareNestedDockerEnvironment(
          effectiveCommand,
          getShell().shell,
          relay
        );
        return runInTmux(prepared.command, currentOptions).then(
          (result) => {
            if (!result.success) {
              prepared.cleanup();
            }
            return result;
          },
          (error) => {
            prepared.cleanup();
            throw error;
          }
        );
      }
      return runInTmux(effectiveCommand, currentOptions);
    case 'docker':
      return runInDocker(effectiveCommand, currentOptions);
    case 'ssh':
      return runInSsh(effectiveCommand, currentOptions);
    default:
      return Promise.resolve({
        success: false,
        message: `Unknown isolation environment: ${backend}`,
      });
  }
}

export {
  isCommandAvailable,
  hasTTY,
  getShellInteractiveFlag,
  isInteractiveShellCommand,
  isShellInvocationWithArgs,
  buildShellWithArgsCmdArgs,
  buildDisplayCommand,
  detectShellInEnvironment,
  runInScreen,
  runInTmux,
  runInDocker,
  buildDockerRuntimeArgs,
  buildDockerRuntimeStatusLines,
  buildDockerRuntimeMetadata,
  runInSsh,
  runIsolated,
  runAsIsolatedUser,
  wrapCommandWithUser,
  getTimestamp,
  generateLogFilename,
  createLogHeader,
  createLogFooter,
  writeLogFile,
  appendLogFile,
  getLogDir,
  createLogPath,
  getScreenVersion,
  supportsLogfileOption,
  resetScreenVersionCache,
  canRunLinuxDockerImages,
  getDefaultDockerImage,
  dockerImageExists,
  dockerPullImage,
};
