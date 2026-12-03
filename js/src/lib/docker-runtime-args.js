/**
 * Docker runtime options shared by `docker run`, `[Isolation]` status lines
 * and execution-record metadata: privileged mode, the init process
 * (issue #244), the stop grace period (issue #265), environment, volumes,
 * mounts, networks (issue #150) and resource limits (issue #176).
 */

const { getDockerNetworks } = require('./docker-network-lifecycle');
const {
  buildResourceLimitsStatusLine,
  normalizeResourceLimits,
} = require('./docker-resource-limits');
const { getOnKillResumeDelay } = require('./recovery-delay');

const VALUE_OPTIONS = {
  '--cap-drop': 'capDrop',
  '--cap-add': 'capAdd',
  '--security-opt': 'securityOpt',
  '--tmpfs': 'tmpfs',
  '--env-file': 'envFiles',
  '--docker-user': 'dockerUser',
  '--pids-limit': 'pidsLimit',
};
const REPEATABLE = ['capDrop', 'capAdd', 'securityOpt', 'tmpfs', 'envFiles'];
const NESTED_DOCKER_ENV = 'START_NESTED_DOCKER_ENV';

function envName(entry) {
  const name = entry.split('=', 1)[0];
  if (!name || name.includes('\0')) {
    throw new Error('Option --env requires NAME or NAME=VALUE');
  }
  return name;
}

function envNames(entries = []) {
  return [...new Set((entries || []).map((entry) => entry.split('=', 1)[0]))];
}

function inheritedDockerEnvironment(parent) {
  return new Map(JSON.parse(parent[NESTED_DOCKER_ENV] || '[]'));
}

// Inline values are scoped to the child process that launches Docker.
function dockerClientEnv(entries = [], parent = process.env) {
  const env = Object.assign(Object.create(null), parent);
  const nested = inheritedDockerEnvironment(parent);
  delete env[NESTED_DOCKER_ENV];
  for (const entry of entries || []) {
    const name = envName(entry);
    const equals = entry.indexOf('=');
    if (equals >= 0) {
      env[name] = entry.slice(equals + 1);
    } else if (nested.has(name)) {
      const value = nested.get(name);
      if (value === null) {
        delete env[name];
      } else {
        env[name] = value;
      }
    } else if (Object.hasOwn(parent, name)) {
      env[name] = parent[name];
    } else {
      delete env[name];
    }
  }
  return env;
}

// Transport the values without applying container variables such as PATH to
// transport programs or to the shell that launches the inner CLI.
function relayDockerEnvironment(entries) {
  const environment = dockerClientEnv(entries);
  const values = envNames(entries).map((name) => [
    name,
    Object.hasOwn(environment, name) ? environment[name] : null,
  ]);
  return { [NESTED_DOCKER_ENV]: JSON.stringify(values) };
}

// An existing tmux server does not inherit the invoking client's environment.
function prepareNestedDockerEnvironment(command, shell, environment) {
  const fs = require('node:fs');
  const path = require('node:path');
  const os = require('node:os');
  const { shellQuote } = require('./isolation-log-utils');
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'start-env-'));
  const file = path.join(directory, 'vars');
  const cleanup = () => fs.rmSync(directory, { recursive: true, force: true });
  try {
    fs.writeFileSync(
      file,
      `export ${NESTED_DOCKER_ENV}=${shellQuote(environment[NESTED_DOCKER_ENV])}\n`,
      { mode: 0o600 }
    );
  } catch (error) {
    cleanup();
    throw error;
  }
  const script = '. "$1"; rm -f "$1"; rmdir "$2"; shift 2; exec "$@"';
  return {
    command: [
      'sh',
      '-c',
      script,
      'start-env',
      file,
      directory,
      shell,
      '-c',
      command,
    ]
      .map(shellQuote)
      .join(' '),
    cleanup,
  };
}

// A private env file keeps inline assignments away from both the Docker
// client's own environment (e.g. PATH) and its command line.
function prepareInlineEnvironment(options) {
  const nested = inheritedDockerEnvironment(process.env);
  const values = new Map(
    (options.env || []).map((entry) => {
      const name = envName(entry);
      const relayed = nested.get(name);
      return [
        name,
        entry === name && typeof relayed === 'string'
          ? `${name}=${relayed}`
          : entry,
      ];
    })
  );
  const assignments = [];
  const env = [];
  for (const [name, entry] of values) {
    const value = entry.slice(name.length + 1);
    // Docker's env-file format is line-based, with a bounded line length.
    if (
      entry === name ||
      !/^[A-Za-z_][A-Za-z0-9_]*$/.test(name) ||
      /[\r\n]/.test(value) ||
      Buffer.byteLength(entry) > 32768
    ) {
      env.push(entry);
    } else {
      assignments.push(entry);
    }
  }
  if (!assignments.length) {
    return { options, temporary: false, cleanup() {} };
  }

  const fs = require('node:fs');
  const path = require('node:path');
  const directory = fs.mkdtempSync(
    path.join(require('node:os').tmpdir(), 'start-env-')
  );
  const cleanup = () => fs.rmSync(directory, { recursive: true, force: true });
  const file = path.join(directory, 'vars');
  try {
    fs.writeFileSync(file, `${assignments.join('\n')}\n`, { mode: 0o600 });
  } catch (error) {
    cleanup();
    throw error;
  }
  return {
    options: { ...options, env, envFiles: [...(options.envFiles || []), file] },
    temporary: true,
    cleanup,
  };
}

function parse(args, index, options) {
  const arg = args[index];
  const [flag] = arg.split('=', 1);
  if (arg === '--read-only-rootfs' || arg === '--hardened') {
    options[arg === '--hardened' ? 'hardened' : 'readOnlyRootfs'] = true;
    return 1;
  }
  const field = Object.hasOwn(VALUE_OPTIONS, flag) ? VALUE_OPTIONS[flag] : null;
  if (!field && flag !== '--env' && flag !== '-e') {
    return 0;
  }
  const inline = flag !== arg;
  const value = inline ? arg.slice(flag.length + 1) : args[index + 1];
  if (
    !value ||
    value === '--' ||
    (value.startsWith('-') && !(field === 'pidsLimit' && value === '-1'))
  ) {
    throw new Error(
      `Option ${flag} requires ${field ? 'a value' : 'NAME or NAME=VALUE'}`
    );
  }
  if (!field) {
    envName(value);
    options.env.push(value);
  } else if (REPEATABLE.includes(field)) {
    (options[field] ??= []).push(value);
  } else if (field === 'pidsLimit') {
    const count = Number(value);
    if (!/^(?:-1|[1-9][0-9]*)$/.test(value) || !Number.isSafeInteger(count)) {
      throw new Error('Option --pids-limit requires a positive integer or -1');
    }
    options.pidsLimit = count;
  } else {
    options[field] = value;
  }
  return inline ? 1 : 2;
}

function validate(options) {
  if (
    (options.hardened ||
      options.readOnlyRootfs ||
      Object.values(VALUE_OPTIONS).some(
        (field) => options[field] !== null && options[field] !== undefined
      )) &&
    !(options.isolatedStack || [options.isolated]).includes('docker')
  ) {
    throw new Error(
      'Docker hardening and --env-file options require Docker isolation'
    );
  }
  if (options.hardened && options.privileged) {
    throw new Error('--hardened cannot be used with --privileged');
  }
}

function dockerSettings(options) {
  const settings = {};
  for (const field of Object.values(VALUE_OPTIONS)) {
    if (options[field] !== null && options[field] !== undefined) {
      settings[field] = options[field];
    }
  }
  if (options.hardened) {
    settings.capDrop = [...new Set(['ALL', ...(options.capDrop || [])])];
    settings.securityOpt = [
      ...new Set(['no-new-privileges', ...(options.securityOpt || [])]),
    ];
    settings.tmpfs = options.tmpfs?.some(
      (spec) => spec.split(':', 1)[0] === '/tmp'
    )
      ? options.tmpfs
      : ['/tmp', ...(options.tmpfs || [])];
    settings.pidsLimit ??= 256;
  }
  if (options.hardened || options.readOnlyRootfs) {
    settings.readOnlyRootfs = true;
  }
  return settings;
}

function dockerSettingArgs(options, wrapper = false) {
  const settings = dockerSettings(options);
  const args = [];
  for (const [flag, field] of Object.entries(VALUE_OPTIONS)) {
    const value = settings[field];
    if (value === null || value === undefined) {
      continue;
    }
    const dockerFlag = !wrapper && field === 'dockerUser' ? '--user' : flag;
    for (const entry of Array.isArray(value) ? value : [value]) {
      args.push(dockerFlag, String(entry));
    }
  }
  if (settings.readOnlyRootfs) {
    args.push(wrapper ? '--read-only-rootfs' : '--read-only');
  }
  return args;
}

/**
 * Number of kill recoveries requested at launch; a recovery command on its own
 * implies one (issue #176).
 * @param {object} options - Options (onKillResume, recoveryCommand, onKillResumeDelay)
 * @returns {?number} Attempt limit, or null when recovery is off
 */
function getOnKillResume(options = {}) {
  const count = Number(options.onKillResume) || 0;
  if (count > 0) {
    return count;
  }
  return options.recoveryCommand ? 1 : null;
}

/**
 * Whether a stop grace period was chosen (issue #265); 0 is a valid choice.
 * @param {object} options - Options (stopTimeout)
 * @returns {boolean}
 */
function hasStopTimeout(options = {}) {
  return options.stopTimeout !== null && options.stopTimeout !== undefined;
}

/**
 * Build the docker run runtime argument list contributed by configurable
 * container options: privileged mode, environment variables, volumes/bind
 * mounts, --mount specs, network configuration and resource limits. Returned
 * in a stable order so they can be spliced into the `docker run` argv before
 * the image name.
 * @param {object} options - Options (privileged, init, stopTimeout, env, volumes, mounts, network, networkAliases, resourceLimits)
 * @returns {string[]} Docker CLI arguments
 */
function buildDockerRuntimeArgs(options = {}) {
  const args = [];
  if (options.privileged) {
    args.push('--privileged');
  }
  // tini as PID 1 reaps orphaned processes (issue #244).
  if (options.init) {
    args.push('--init');
  }
  // A plain `docker stop` then waits this long before SIGKILL (issue #265).
  if (hasStopTimeout(options)) {
    args.push('--stop-timeout', String(options.stopTimeout));
  }
  args.push(...dockerSettingArgs(options));
  for (const envVar of envNames(options.env)) {
    args.push('-e', envVar);
  }
  if (options.timeoutMs) {
    args.push('-e', `START_TIMEOUT_SECONDS=${options.timeoutMs / 1000}`);
  }
  // Execution identity (issue #230); last, so a user `--env` cannot spoof it.
  const executionEnv = require('./execution-env');
  for (const envVar of executionEnv.executionEnvAssignments(
    executionEnv.executionEnvFromOptions(options)
  )) {
    args.push('-e', envVar);
  }
  for (const label of require('./docker-labels').dockerLabels(options)) {
    args.push('--label', label);
  }
  for (const volume of options.volumes || []) {
    args.push('-v', volume);
  }
  for (const mount of options.mounts || []) {
    args.push('--mount', mount);
  }
  const [firstNetwork] = getDockerNetworks(options);
  if (firstNetwork) {
    args.push('--network', firstNetwork);
  }
  for (const alias of options.networkAliases || []) {
    args.push('--network-alias', alias);
  }
  const pidsLimit = dockerSettings(options).pidsLimit;
  args.push(
    ...normalizeResourceLimits(options.resourceLimits).filter(
      (flag) => pidsLimit === undefined || !flag.startsWith('--pids-limit=')
    )
  );
  return args;
}

/**
 * Build the human-readable `[Isolation]` status lines for docker runtime
 * options (volumes, mounts, env, privileged, networks, resource limits and
 * the launch-time recovery command). Empty collections and a falsy privileged
 * flag contribute no lines.
 * @param {object} options - Options (volumes, mounts, env, privileged, network, networks, networkAliases, resourceLimits, onKillResume, recoveryCommand, onKillResumeDelay)
 * @returns {string[]} Status lines for the start block / log header
 */
function buildDockerRuntimeStatusLines(options = {}) {
  const lines = [];
  if (options.timeoutMs) {
    lines.push(`[Isolation] Timeout: ${options.timeoutMs / 1000}s`);
  }
  if (options.labels && options.labels.length > 0) {
    lines.push(`[Isolation] Labels: ${options.labels.join(', ')}`);
  }
  if (options.volumes && options.volumes.length > 0) {
    lines.push(`[Isolation] Volumes: ${options.volumes.join(', ')}`);
  }
  if (options.mounts && options.mounts.length > 0) {
    lines.push(`[Isolation] Mounts: ${options.mounts.join(', ')}`);
  }
  if (options.env && options.env.length > 0) {
    lines.push(`[Isolation] Env: ${envNames(options.env).join(', ')}`);
  }
  const settings = dockerSettingArgs(options, true);
  if (settings.length) {
    lines.push(`[Isolation] Docker options: ${settings.join(' ')}`);
  }
  if (options.privileged) {
    lines.push(`[Isolation] Privileged: true`);
  }
  if (options.init) {
    lines.push(`[Isolation] Init: true`);
  }
  if (hasStopTimeout(options)) {
    lines.push(`[Isolation] Stop timeout: ${options.stopTimeout}s`);
  }
  const networks = getDockerNetworks(options);
  if (networks.length > 0) {
    lines.push(`[Isolation] Network: ${networks[0]}`);
  }
  if (networks.length > 1) {
    lines.push(`[Isolation] Networks: ${networks.join(', ')}`);
  }
  if (options.networkAliases && options.networkAliases.length > 0) {
    lines.push(
      `[Isolation] Network aliases: ${options.networkAliases.join(', ')}`
    );
  }
  const limitsLine = buildResourceLimitsStatusLine(options.resourceLimits);
  if (limitsLine) {
    lines.push(limitsLine);
  }
  const limitsSummary = require('./docker-resource-options').limitsLogLine(
    options
  );
  if (limitsSummary) {
    lines.push(limitsSummary);
  }
  const onKillResume = getOnKillResume(options);
  if (onKillResume) {
    const what = options.recoveryCommand || 'the original command';
    const delay = getOnKillResumeDelay(options);
    const after = delay ? ` after a random ${delay}s delay` : '';
    lines.push(
      `[Isolation] On kill: resume up to ${onKillResume} time(s)${after} with ${what}`
    );
  }
  return lines;
}

/**
 * Build the execution-record metadata for docker runtime options, normalizing
 * empty collections and a falsy privileged flag to `null`.
 * @param {object} options - Options (volumes, mounts, env, privileged, network, networks, networkAliases, resourceLimits, onKillResume, recoveryCommand, onKillResumeDelay)
 * @returns {object} Record metadata
 */
function buildDockerRuntimeMetadata(options = {}) {
  const networks = getDockerNetworks(options);
  const resourceLimits = normalizeResourceLimits(options.resourceLimits);
  return {
    volumes:
      options.volumes && options.volumes.length > 0 ? options.volumes : null,
    mounts: options.mounts && options.mounts.length > 0 ? options.mounts : null,
    env: options.env?.length ? envNames(options.env) : null,
    ...dockerSettings(options),
    labels: options.labels && options.labels.length > 0 ? options.labels : null,
    commandHandoff: options.detached ? true : null,
    privileged: options.privileged || null,
    init: options.init || null,
    stopTimeout: hasStopTimeout(options) ? options.stopTimeout : null,
    ...(options.timeoutMs ? { timeoutMs: options.timeoutMs } : {}),
    network: networks[0] || null,
    networks: networks.length > 0 ? networks : null,
    networkAliases:
      options.networkAliases && options.networkAliases.length > 0
        ? options.networkAliases
        : null,
    resourceLimits: resourceLimits.length > 0 ? resourceLimits : null,
    resolvedLimits: options.resolvedLimits || null,
    resourceLimitSpecs: options.resourceLimitSpecs || null,
    onKillResumeMemory: options.onKillResumeMemory || null,
    ...(options.cpuPenaltyConfig
      ? {
          cpuPenaltyConfig: options.cpuPenaltyConfig,
          baseResourceLimits: resourceLimits,
        }
      : {}),
    onKillResume: getOnKillResume(options),
    recoveryCommand: options.recoveryCommand || null,
    onKillResumeDelay: getOnKillResume(options)
      ? getOnKillResumeDelay(options)
      : null,
  };
}

module.exports = {
  parse,
  validate,
  dockerSettingArgs,
  dockerClientEnv,
  relayDockerEnvironment,
  prepareNestedDockerEnvironment,
  prepareInlineEnvironment,
  envNames,
  buildDockerRuntimeArgs,
  buildDockerRuntimeStatusLines,
  buildDockerRuntimeMetadata,
  getOnKillResume,
};
