/** Docker multi-network lifecycle helpers. */

import { captureIsolationClient } from './command-stream.js';

// Opt-in tracing, off by default: the multi-network attachment sequence
// (`docker create` -> `docker network connect` -> `docker start`) previously
// failed in CI with nothing but an exit code to go on (issue #158). Enable with
// START_DEBUG=1 to see every docker invocation, its status and its output.
const DEBUG =
  process.env.START_DEBUG === '1' || process.env.START_DEBUG === 'true';

function debugLog(message) {
  if (DEBUG) {
    console.error(`[docker-network] ${message}`);
  }
}

function getDockerNetworks(options = {}) {
  return options.networks?.length
    ? options.networks
    : options.network
      ? [options.network]
      : [];
}

async function runDockerCommand(args, { env, useCommandStream } = {}) {
  debugLog(`$ docker ${args.join(' ')}`);
  let result;
  try {
    result = await captureIsolationClient('docker', args, {
      env,
      useCommandStream,
    });
    if (result.error) {
      throw result.error;
    }
  } catch (error) {
    debugLog(`spawn failed: ${error.message}`);
    throw error;
  }
  debugLog(
    `exit=${result.status} stdout=${JSON.stringify(
      (result.stdout || '').trim()
    )} stderr=${JSON.stringify((result.stderr || '').trim())}`
  );
  if (result.status !== 0) {
    throw new Error(
      result.stderr.trim() ||
        result.stdout.trim() ||
        `docker ${args[0]} exited with code ${result.status}`
    );
  }
  return result.stdout.trim();
}

async function connectAdditionalDockerNetworks(containerName, options = {}) {
  const networks = getDockerNetworks(options);
  debugLog(
    `connecting ${containerName} to additional networks: ${
      networks.slice(1).join(', ') || '<none>'
    }`
  );
  for (const network of networks.slice(1)) {
    await runDockerCommand(['network', 'connect', network, containerName], {
      useCommandStream: options.useCommandStream,
    });
  }
}

export {
  connectAdditionalDockerNetworks,
  debugLog,
  getDockerNetworks,
  runDockerCommand,
};
