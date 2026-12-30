import path from 'node:path';
import { setupArgs, setupContainerId, runSetupClient } from './docker-setup.js';
import { buildRecoverySelectorArgs } from './execution-recovery.js';
import { generateSessionName } from './args-parser.js';
import { captureIsolationClient } from './command-stream.js';
import {
  buildDockerRuntimeArgs,
  dockerClientEnv,
  prepareInlineEnvironment,
} from './docker-runtime-args.js';
import {
  toShellWords,
  isInteractiveShellCommand,
  isShellInvocationWithArgs,
  buildShellWithArgsCmdArgs,
  buildDisplayCommand,
} from './shell-utils.js';
import * as outputBlocks from './output-blocks.js';
import {
  connectAdditionalDockerNetworks,
  getDockerNetworks,
  runDockerCommand,
} from './docker-network-lifecycle.js';
import {
  buildAttachedDockerKeptMessage,
  readDockerContainerState,
  recordAttachedDockerPostMortem,
  DOCKER_CONTAINER_CLEANUP_POLICY,
  getDockerContainerCleanupPolicy,
  shouldCleanupDockerContainer,
  getDockerContainerCleanupInstructions,
  appendDockerContainerCleanupPolicyMessage,
  readDockerContainerStatus,
  removeDockerContainer,
  startDetachedDockerCompletionWatcher,
  spawnAttachedDocker,
} from './docker-cleanup.js';
import {
  isCommandAvailable,
  hasTTY,
  detectShellInEnvironment,
  getShellInteractiveFlag,
} from './isolation.js';
import {
  isDockerAvailable,
  dockerImageExists,
  dockerPullImage,
} from './docker-utils.js';
import { resolveResourceOptions } from './docker-resource-options.js';
import { runCommand } from './execution-control.js';
import { randomUUID } from 'node:crypto';
import {
  buildCommandHandoffArgs,
  commandHandoffPath,
} from './docker-command-handoff.js';
import { startAttachedDiagnostics } from './attached-diagnostics.js';
import { startAttachedDeadline } from './execution-deadline.js';

const DEBUG =
  process.env.START_DEBUG === '1' || process.env.START_DEBUG === 'true';

/**
 * Run command in Docker container
 * @param {string} command - Command to execute
 * @param {object} options - Options (image, session/name, detached, user, keepAlive, container cleanup policy, volumes, mounts, env, privileged)
 * @returns {Promise<{success: boolean, containerName: string, message: string}>}
 */
async function runInDocker(command, options = {}) {
  const dockerNotAvailableError = !isCommandAvailable('docker')
    ? 'Docker is not installed. Install Docker from https://docs.docker.com/get-docker/'
    : !isDockerAvailable()
      ? 'Docker is installed but not running. Please start Docker Desktop or the Docker daemon, then try again.'
      : null;

  if (dockerNotAvailableError) {
    if (options.image) {
      const pullCmd = `docker pull ${options.image}`;
      console.log(outputBlocks.createVirtualCommandBlock(pullCmd));
      console.log();
      // ✗ and │ come from createFinishBlock() AFTER the error message (issue #89)
    }
    return Promise.resolve({
      success: false,
      containerName: null,
      message: dockerNotAvailableError,
    });
  }

  if (!options.image) {
    return Promise.resolve({
      success: false,
      containerName: null,
      message: 'Docker isolation requires --image option',
    });
  }

  if (!options.resolvedLimits) {
    try {
      Object.assign(options, resolveResourceOptions(options, runCommand));
    } catch (error) {
      return Promise.resolve({
        success: false,
        containerName: null,
        message: error.message,
      });
    }
  }
  const containerName = options.session || generateSessionName('docker');
  const attribution = {
    ...options,
    containerName,
    sessionId: options.sessionId || options.executionId || randomUUID(),
  };
  const containerExistedBeforeLaunch =
    readDockerContainerStatus(containerName) !== null;
  const cleanupPolicy = getDockerContainerCleanupPolicy(options);
  if (!dockerImageExists(options.image)) {
    // Pass logPath so the image-preparation phase (docker pull) is recorded in
    // the session log, keeping it a gap-free record of the run (issue #138).
    const pullResult = dockerPullImage(options.image, options.logPath);
    if (!pullResult.success) {
      return Promise.resolve({
        success: false,
        containerName: null,
        message: `Failed to pull Docker image: ${options.image}`,
        exitCode: 1,
      });
    }
  }

  const isBareShell = isInteractiveShellCommand(command);
  const shellToUse = isBareShell
    ? 'sh'
    : detectShellInEnvironment('docker', options, options.shell);
  const shellInteractiveFlag = getShellInteractiveFlag(shellToUse);

  console.log(outputBlocks.createCommandLine(buildDisplayCommand(command)));
  console.log();

  let launchEnvironment;
  try {
    launchEnvironment = prepareInlineEnvironment(attribution);
    const dockerEnv = dockerClientEnv(launchEnvironment.options.env);
    const needsNetworkSetup = getDockerNetworks(options).length > 1;
    if (options.detached) {
      const dockerArgs = needsNetworkSetup ? ['create'] : ['run', '-d'];
      if (options.keepAlive) {
        dockerArgs.push('-i', '-t');
      }
      dockerArgs.push('--name', containerName);

      if (options.user) {
        dockerArgs.push('--user', options.user);
      }

      dockerArgs.push(...buildDockerRuntimeArgs(launchEnvironment.options));

      const effectiveCommand = options.keepAlive
        ? `${command}; exec ${shellToUse}`
        : command;
      const shellArgs = shellInteractiveFlag
        ? [shellToUse, shellInteractiveFlag]
        : [shellToUse];
      const mainCmdArgs = isBareShell
        ? toShellWords(command)
        : isShellInvocationWithArgs(effectiveCommand)
          ? buildShellWithArgsCmdArgs(effectiveCommand)
          : [...shellArgs, '-c', effectiveCommand];
      // A recovery command is selected by a marker that `docker cp` drops
      // into the container before it is started again (issue #176).
      const recoveryArgs = options.recoveryCommand
        ? buildRecoverySelectorArgs(mainCmdArgs, {
            shell: shellToUse,
            shellFlag: shellInteractiveFlag,
            recoveryCommand: options.keepAlive
              ? `${options.recoveryCommand}; exec ${shellToUse}`
              : options.recoveryCommand,
          })
        : mainCmdArgs;

      const cmdArgs = buildCommandHandoffArgs(
        recoveryArgs,
        commandHandoffPath(containerName)
      );
      const setup = options.setup
        ? setupArgs(options.setup)
        : { flags: [], prefix: [] };
      dockerArgs.push(
        ...setup.flags,
        options.image,
        ...setup.prefix,
        ...cmdArgs
      );

      if (DEBUG && !options.setup) {
        console.log(`[DEBUG] Running: docker ${dockerArgs.join(' ')}`);
        console.log(`[DEBUG] shell: ${shellToUse}`);
        console.log(`[DEBUG] keepAlive: ${options.keepAlive || false}`);
        console.log(
          `[DEBUG] autoRemoveDockerContainer: ${options.autoRemoveDockerContainer || false}`
        );
        console.log(`[DEBUG] docker cleanup policy: ${cleanupPolicy}`);
      }

      const dockerResult = options.setup
        ? await runSetupClient(dockerArgs, dockerEnv)
        : await captureIsolationClient('docker', dockerArgs, {
            env: dockerEnv,
            useCommandStream: options.useCommandStream,
          });

      launchEnvironment.cleanup();
      if (dockerResult.error) {
        throw dockerResult.error;
      }
      if (dockerResult.status !== 0) {
        if (options.setup) {
          throw new Error(
            `Docker setup launch failed (exit ${dockerResult.status})`
          );
        }
        const dockerError =
          dockerResult.stderr.trim() ||
          dockerResult.stdout.trim() ||
          `docker exited with code ${dockerResult.status}`;
        if (
          !containerExistedBeforeLaunch &&
          readDockerContainerStatus(containerName) === 'created'
        ) {
          removeDockerContainer(containerName, options.logPath);
        }
        throw new Error(dockerError);
      }

      const containerId = options.setup
        ? setupContainerId(options.setup)
        : dockerResult.stdout.trim();
      const target = options.setup ? containerId : containerName;

      if (needsNetworkSetup) {
        try {
          await connectAdditionalDockerNetworks(target, options);
          await runDockerCommand(['start', target], {
            useCommandStream: options.useCommandStream,
          });
        } catch (error) {
          if (!containerExistedBeforeLaunch) {
            removeDockerContainer(target, options.logPath);
          }
          throw error;
        }
      }

      if (!options.deferCompletionWatcher) {
        startDetachedDockerCompletionWatcher(
          target,
          cleanupPolicy,
          options.logPath,
          options.executionId || null,
          {
            containerId,
            recoverOnKill: Boolean(options.onKillResume),
            cpuOptions: options,
            timeoutMs: options.timeoutMs,
            stopTimeout: options.stopTimeout,
          }
        );
      }

      let message = options.setup
        ? `Detached Docker setup launched: ${containerName}`
        : `Command started in detached docker container: ${containerName}`;
      message += `\nContainer ID: ${containerId.substring(0, 12)}`;
      if (options.keepAlive) {
        message += `\nContainer will stay alive after command completes.`;
      } else {
        message += `\nContainer will exit automatically after command completes.`;
      }
      message = appendDockerContainerCleanupPolicyMessage(
        message,
        containerName,
        cleanupPolicy
      );
      message += `\nAttach with: $ --attach ${containerName} (or docker attach ${containerName})`;
      message += `\nView logs: docker logs ${containerName}`;
      if (options.logPath) {
        message += `\nLive log: ${options.logPath}`;
      }

      return Promise.resolve({
        success: true,
        containerName,
        containerId,
        message,
      });
    } else {
      const needsCreate =
        needsNetworkSetup ||
        Boolean(options.timeoutMs) ||
        launchEnvironment.temporary;
      const dockerArgs = [needsCreate ? 'create' : 'run'];
      dockerArgs.push(hasTTY() ? '-it' : '-i');
      dockerArgs.push('--name', containerName);
      if (options.user) {
        dockerArgs.push('--user', options.user);
      }
      dockerArgs.push(...buildDockerRuntimeArgs(launchEnvironment.options));
      if (DEBUG) {
        console.log(`[DEBUG] shell: ${shellToUse}`);
      }
      const shellCmdArgs = shellInteractiveFlag
        ? [shellToUse, shellInteractiveFlag]
        : [shellToUse];
      // Bare shell: pass directly with -i (avoids bash-inside-bash, issue #84; -i ensures interactive).
      // Shell with -c: pass directly as argv (avoids double-wrapping and quote-stripping, issue #91).
      let attachedCmdArgs;
      if (isBareShell) {
        const parts = toShellWords(command);
        const bareFlag = getShellInteractiveFlag(parts[0]);
        attachedCmdArgs =
          bareFlag && !parts.includes(bareFlag)
            ? [parts[0], bareFlag, ...parts.slice(1)]
            : parts;
      } else if (isShellInvocationWithArgs(command)) {
        attachedCmdArgs = buildShellWithArgsCmdArgs(command);
      } else {
        attachedCmdArgs = [...shellCmdArgs, '-c', command];
      }
      dockerArgs.push(options.image, ...attachedCmdArgs);

      if (DEBUG) {
        console.log(`[DEBUG] Running: docker ${dockerArgs.join(' ')}`);
      }

      let createdId;
      if (needsCreate) {
        try {
          createdId = await runDockerCommand(dockerArgs, {
            env: dockerEnv,
            useCommandStream: options.useCommandStream,
          });
          launchEnvironment.cleanup();
          if (needsNetworkSetup) {
            await connectAdditionalDockerNetworks(containerName, options);
          }
        } catch (error) {
          if (!containerExistedBeforeLaunch) {
            removeDockerContainer(containerName, options.logPath);
          }
          throw error;
        }
      }

      const startTime = Date.now();
      const launchArgs = needsCreate
        ? ['start', '-a', '-i', containerName]
        : dockerArgs;
      const diagnostics = startAttachedDiagnostics(containerName, options);
      let child;
      try {
        child = await spawnAttachedDocker(
          launchArgs,
          options.logPath,
          needsCreate ? undefined : dockerEnv
        );
      } catch (error) {
        await diagnostics.finish(null);
        if (createdId && !containerExistedBeforeLaunch) {
          removeDockerContainer(containerName, options.logPath);
        }
        return {
          success: false,
          containerName,
          message: `Failed to start docker: ${error.message}`,
        };
      }
      const finishDeadline = startAttachedDeadline(createdId, options);

      return new Promise((resolve) => {
        child.on('exit', async (code) => {
          const timedOut = await finishDeadline();
          const durationMs = Date.now() - startTime;
          const exitCode = code ?? 1;
          let message = `Docker container "${containerName}" exited with code ${exitCode}`;
          if (timedOut) {
            message += ` after exceeding the ${options.timeoutMs / 1000}s deadline`;
          }
          // Bare shell exited non-zero quickly → startup file error; suggest --norc (issue #84).
          if (isBareShell && exitCode !== 0 && durationMs < 3000) {
            const shell0 = toShellWords(command)[0];
            // prettier-ignore
            const norc = path.basename(shell0) === 'zsh' ? '--no-rcs' : '--norc';
            const hint = `Hint: The shell exited immediately — its startup file (.bashrc/.zshrc) may have errors.\nTry skipping startup files: ${shell0} ${norc}`;
            console.log(hint);
            message += `\n${hint}`;
          }

          const dockerState = readDockerContainerState(containerName);
          const diagnosticFacts = await diagnostics.finish(dockerState);
          const oomKilled = dockerState ? dockerState.oomKilled : null;
          const postMortem = (removed) =>
            recordAttachedDockerPostMortem({
              containerName,
              state: dockerState,
              logPath: options.logPath,
              removed,
            });
          const launchFailed =
            !containerExistedBeforeLaunch &&
            readDockerContainerStatus(containerName) === 'created';

          let containerRemoved = false;
          if (launchFailed) {
            if (removeDockerContainer(containerName, options.logPath)) {
              containerRemoved = true;
              message += `\nContainer removed after launch failure.`;
            } else {
              message += `\nWarning: failed to remove container after launch failure.`;
            }
          } else if (
            shouldCleanupDockerContainer(cleanupPolicy, exitCode, oomKilled)
          ) {
            if (removeDockerContainer(containerName, options.logPath)) {
              containerRemoved = true;
              message += `\nContainer removed after completion.${postMortem(true)}`;
            } else {
              message += `\nWarning: failed to remove container automatically.`;
              message += `\nRemove when done: docker rm -f ${containerName}`;
            }
          } else if (cleanupPolicy === DOCKER_CONTAINER_CLEANUP_POLICY.KEEP) {
            message += `\n${getDockerContainerCleanupInstructions(containerName)}${postMortem(false)}`;
          } else if (
            cleanupPolicy === DOCKER_CONTAINER_CLEANUP_POLICY.KEEP_ON_FAIL ||
            cleanupPolicy === DOCKER_CONTAINER_CLEANUP_POLICY.DEFAULT
          ) {
            message += `${buildAttachedDockerKeptMessage({
              containerName,
              exitCode,
              oomKilled,
              logPath: options.logPath,
            })}${postMortem(false)}`;
          }

          resolve({
            success: exitCode === 0,
            containerName,
            diagnostics: diagnosticFacts,
            message,
            exitCode,
            containerRemoved,
            timedOut,
          });
        });

        child.on('error', async (err) => {
          await finishDeadline();
          await diagnostics.finish(null);
          resolve({
            success: false,
            containerName,
            message: `Failed to start docker: ${err.message}`,
          });
        });
      });
    }
  } catch (err) {
    return Promise.resolve({
      success: false,
      containerName,
      message: `Failed to run in docker: ${err.message}`,
    });
  } finally {
    launchEnvironment?.cleanup();
  }
}

export { runInDocker };
