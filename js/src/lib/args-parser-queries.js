/**
 * Query and control option parsing for the start-command wrapper.
 *
 * These options never launch a new command from scratch: they address an
 * already tracked execution by UUID or session name. They are kept in their own
 * module so `args-parser.js` stays focused on the launch options.
 *
 * Query modes:   --status, --list [--running]
 * Control modes: --upload-log, --stop, --terminate, --attach [--read-only],
 *                --pause [--pause-reason <text>] [--paused-by <name>],
 *                --unpause (issue #263),
 *                --resume [-- <command>], --resume-all,
 *                --cleanup [<uuid-or-session-name>]
 * Naming modes:  --alias <id> <name>, --rename <id> <name> (issue #231)
 */

/**
 * Valid output formats for --status/--list and the machine-readable
 * --resume/--resume-all summaries.
 */
const VALID_OUTPUT_FORMATS = ['links-notation', 'json', 'text'];

/**
 * Default values for every query/control option.
 * @returns {object} Fresh defaults (never share the same object between parses)
 */
function createQueryOptionDefaults() {
  return {
    status: null, // UUID/session name to show status for
    list: false, // List all tracked execution records
    running: false, // Restrict --list to executions that are still running
    uploadLog: null, // UUID/session name whose stored log should be uploaded
    noSanitize: false,
    removeOriginal: false,
    outputFormat: null, // Output format (links-notation, json, text)
    stop: null, // UUID/session name to stop gracefully
    terminate: null, // UUID/session name to terminate immediately
    pause: null, // UUID/session name of a docker execution to freeze
    unpause: null, // UUID/session name of a paused docker execution to thaw
    pauseReason: null, // Why --pause froze the execution (recorded)
    pausedBy: null, // Who --pause froze the execution for (recorded)
    attach: null, // UUID/session name whose terminal should be attached
    readOnly: false, // Follow --attach output without forwarding stdin
    resume: null, // UUID/session name to resume (optionally with a new command)
    resumeAll: false, // Re-attach/resume every execution still marked running
    cleanup: false, // Clean up stale "executing" records
    cleanupDryRun: false, // Show what would be cleaned without cleaning
    cleanupTarget: null, // UUID/session name whose containers and images --cleanup removes
    alias: null, // Execution that --alias adds a name to
    rename: null, // Execution that --rename renames
    newName: null, // Name given by --alias/--rename
  };
}

/**
 * Options that take a `<uuid-or-session-name>` argument, mapped to the wrapper
 * option they populate.
 */
const IDENTIFIER_OPTIONS = {
  '--setup-status': 'setupStatus',
  '--setup-wait': 'setupWait',
  '--setup-release': 'setupRelease',
  '--setup-abort': 'setupAbort',
  '--docker-setup': 'dockerSetupSeconds',
  '--status': 'status',
  '--upload-log': 'uploadLog',
  '--stop': 'stop',
  '--terminate': 'terminate',
  '--pause': 'pause',
  '--unpause': 'unpause',
  '--attach': 'attach',
  '--resume': 'resume',
};

/**
 * Boolean flags with no argument.
 */
const FLAG_OPTIONS = {
  '--no-sanitize': (options) => {
    options.noSanitize = true;
  },
  '--remove-original': (options) => {
    options.removeOriginal = true;
  },
  '--list': (options) => {
    options.list = true;
  },
  '--running': (options) => {
    options.running = true;
  },
  '--read-only': (options) => {
    options.readOnly = true;
  },
  '--resume-all': (options) => {
    options.resumeAll = true;
  },
};

/**
 * `--cleanup` and `--cleanup-dry-run` take an optional execution: without one
 * they clean up stale records, with one they remove that execution's Docker
 * containers and snapshot images (issue #224).
 */
const CLEANUP_OPTIONS = {
  '--cleanup': false,
  '--cleanup-dry-run': true,
};

function parseCleanupOption(args, index, options) {
  const arg = args[index];
  const equals = arg.indexOf('=');
  const name = equals === -1 ? arg : arg.slice(0, equals);
  if (!(name in CLEANUP_OPTIONS)) {
    return 0;
  }
  options.cleanup = true;
  options.cleanupDryRun = options.cleanupDryRun || CLEANUP_OPTIONS[name];
  if (equals !== -1) {
    const value = arg.slice(equals + 1);
    if (!value) {
      throw new Error(
        `Option ${name} requires a UUID or session name argument`
      );
    }
    options.cleanupTarget = value;
    return 1;
  }
  const next = args[index + 1];
  if (next !== undefined && !next.startsWith('-')) {
    options.cleanupTarget = next;
    return 2;
  }
  return 1;
}

function hasValue(value) {
  return value !== null && value !== undefined;
}

/**
 * `--alias <id> <name>` and `--rename <id> <name>` take two arguments.
 */
const NAMING_OPTIONS = {
  '--alias': 'alias',
  '--rename': 'rename',
};

function parseNamingOption(args, index, options) {
  const key = NAMING_OPTIONS[args[index]];
  if (!key) {
    return 0;
  }
  const [identifier, name] = args.slice(index + 1, index + 3);
  if (
    identifier === undefined ||
    name === undefined ||
    identifier.startsWith('-') ||
    name.startsWith('-')
  ) {
    throw new Error(
      `Option ${args[index]} requires a UUID or session name and a new name`
    );
  }
  options[key] = identifier;
  options.newName = name;
  return 3;
}

/**
 * `--pause-reason <text>` and `--paused-by <name>` (issue #263) annotate a
 * `--pause`; their values may contain spaces but not start with `-`.
 */
const PAUSE_DETAIL_OPTIONS = {
  '--pause-reason': 'pauseReason',
  '--paused-by': 'pausedBy',
};

function parsePauseDetailOption(args, index, options) {
  const arg = args[index];
  const equals = arg.indexOf('=');
  const name = equals === -1 ? arg : arg.slice(0, equals);
  const key = PAUSE_DETAIL_OPTIONS[name];
  if (!key) {
    return 0;
  }
  const inline = equals !== -1;
  const value = inline ? arg.slice(equals + 1) : args[index + 1];
  if (!value || (!inline && value.startsWith('-'))) {
    throw new Error(`Option ${name} requires a value`);
  }
  options[key] = value;
  return inline ? 1 : 2;
}

/**
 * Parse a single query/control option.
 * @param {string[]} args - Arguments array
 * @param {number} index - Current index
 * @param {object} options - Options object to populate
 * @returns {number} Number of arguments consumed (0 if not recognized)
 */
function parseQueryOption(args, index, options) {
  const arg = args[index];

  const cleanupConsumed = parseCleanupOption(args, index, options);
  if (cleanupConsumed > 0) {
    return cleanupConsumed;
  }

  const namingConsumed = parseNamingOption(args, index, options);
  if (namingConsumed > 0) {
    return namingConsumed;
  }

  const flag = FLAG_OPTIONS[arg];
  if (flag) {
    flag(options);
    return 1;
  }

  const identifierKey = IDENTIFIER_OPTIONS[arg];
  if (identifierKey) {
    if (index + 1 < args.length && !args[index + 1].startsWith('-')) {
      options[identifierKey] = args[index + 1];
      return 2;
    }
    throw new Error(`Option ${arg} requires a UUID or session name argument`);
  }

  for (const [name, key] of Object.entries(IDENTIFIER_OPTIONS)) {
    const prefix = `${name}=`;
    if (arg.startsWith(prefix)) {
      const value = arg.slice(prefix.length);
      if (!value) {
        throw new Error(
          `Option ${name} requires a UUID or session name argument`
        );
      }
      options[key] = value;
      return 1;
    }
  }

  const pauseDetailConsumed = parsePauseDetailOption(args, index, options);
  if (pauseDetailConsumed > 0) {
    return pauseDetailConsumed;
  }

  // --output-format <format>
  if (arg === '--output-format') {
    if (index + 1 < args.length && !args[index + 1].startsWith('-')) {
      options.outputFormat = args[index + 1].toLowerCase();
      return 2;
    }
    throw new Error(`Option ${arg} requires a format argument`);
  }

  // --output-format=<value>
  if (arg.startsWith('--output-format=')) {
    options.outputFormat = arg.split('=')[1].toLowerCase();
    return 1;
  }

  return 0;
}

/**
 * Modes that address one stored execution and therefore cannot be combined.
 * @param {object} options - Parsed wrapper options
 * @returns {string[]} Names of the modes that are active
 */
function activeQueryModes(options) {
  const modes = [];
  for (const [name, key] of Object.entries(IDENTIFIER_OPTIONS)) {
    if (name.startsWith('--setup-') && hasValue(options[key])) {
      modes.push(name);
    }
  }
  if (hasValue(options.status)) {
    modes.push('--status');
  }
  if (options.list) {
    modes.push('--list');
  }
  if (hasValue(options.uploadLog)) {
    modes.push('--upload-log');
  }
  if (hasValue(options.stop)) {
    modes.push('--stop');
  }
  if (hasValue(options.terminate)) {
    modes.push('--terminate');
  }
  if (hasValue(options.pause)) {
    modes.push('--pause');
  }
  if (hasValue(options.unpause)) {
    modes.push('--unpause');
  }
  if (hasValue(options.attach)) {
    modes.push('--attach');
  }
  if (hasValue(options.resume)) {
    modes.push('--resume');
  }
  if (options.resumeAll) {
    modes.push('--resume-all');
  }
  if (options.cleanup) {
    modes.push('--cleanup');
  }
  if (hasValue(options.alias)) {
    modes.push('--alias');
  }
  if (hasValue(options.rename)) {
    modes.push('--rename');
  }
  return modes;
}

/**
 * Formats are only meaningful for modes that print a machine-readable report.
 */
const OUTPUT_FORMAT_MODES = [
  '--status',
  '--list',
  '--resume',
  '--resume-all',
  '--pause',
  '--unpause',
];

/**
 * Validate query/control options.
 * @param {object} options - Parsed wrapper options
 * @throws {Error} When the combination is not supported
 */
function validateQueryOptions(options) {
  if (options.noSanitize && !hasValue(options.uploadLog)) {
    throw new Error('--no-sanitize is only valid with --upload-log');
  }
  if (options.removeOriginal && !hasValue(options.resume)) {
    throw new Error('--remove-original is only valid with --resume');
  }
  if (hasValue(options.outputFormat)) {
    if (!VALID_OUTPUT_FORMATS.includes(options.outputFormat)) {
      throw new Error(
        `Invalid output format: "${options.outputFormat}". Valid options are: ${VALID_OUTPUT_FORMATS.join(', ')}`
      );
    }
  }

  const modes = activeQueryModes(options);

  if (options.dockerSetupSeconds !== undefined) {
    if (
      !/^[1-9]\d*$/.test(options.dockerSetupSeconds) ||
      Number(options.dockerSetupSeconds) > 86400
    ) {
      throw new Error('--docker-setup requires 1 to 86400 seconds');
    }
    if (
      options.isolated !== 'docker' ||
      !options.detached ||
      modes.length ||
      options.onKillResume ||
      options.sessionId?.includes(':') ||
      options.alwaysCleanupContainer ||
      options.autoRemoveDockerContainer ||
      options.keepContainerOnFail
    ) {
      throw new Error(
        '--docker-setup requires a retained detached Docker launch without automatic resume'
      );
    }
    options.keepContainer = true;
  }
  if (modes.length > 1) {
    throw new Error(
      'Cannot combine --status, --list, --upload-log, --stop, --terminate, --pause, --unpause, --attach, --resume, --resume-all, --cleanup, --alias, or --rename in the same invocation'
    );
  }

  if (
    hasValue(options.outputFormat) &&
    !modes.some((mode) => OUTPUT_FORMAT_MODES.includes(mode))
  ) {
    throw new Error(
      '--output-format option is only valid with --status, --list, --resume, --resume-all, --pause, or --unpause'
    );
  }

  if (options.running && !options.list) {
    throw new Error('--running option is only valid with --list');
  }

  if (options.readOnly && !hasValue(options.attach)) {
    throw new Error('--read-only option is only valid with --attach');
  }

  if (
    (hasValue(options.pauseReason) || hasValue(options.pausedBy)) &&
    !hasValue(options.pause)
  ) {
    throw new Error(
      '--pause-reason and --paused-by options are only valid with --pause'
    );
  }
}

export {
  VALID_OUTPUT_FORMATS,
  activeQueryModes,
  createQueryOptionDefaults,
  parseQueryOption,
  validateQueryOptions,
};
