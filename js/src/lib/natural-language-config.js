/**
 * Global natural-language-mode configuration for start-command (issue #284).
 *
 * Natural language mode is the multi-agent form of `$`: each task is passed to
 * the configured AI targets (formal-ai and/or qwen) with a saved log per target,
 * into a configurable folder that can be turned into a pull request. It is
 * configured globally — through a config file and/or environment — rather than
 * as a one-time per-call flag, so the user does not retype symbols on every
 * invocation.
 *
 * Precedence: environment variables win over the config file, which wins over
 * the built-in defaults.
 */

const fs = require('fs');
const os = require('os');
const path = require('path');

const KNOWN_TARGETS = Object.freeze(['formal-ai', 'qwen']);
const DEFAULT_TARGETS = Object.freeze(['formal-ai', 'qwen']);
// Which targets execute the task instead of only answering it. Agent targets
// get the agentic tool set advertised: the target plans tool calls that
// natural language mode runs in the working directory and feeds back, so
// `$ <task>` does the work. Opt-in (empty default) because the shared golden
// contract pins the plain question-answering request shape; operators enable
// execution via the `agentTargets` config key or START_NL_AGENT_TARGETS.
// Plain targets (e.g. Qwen) answer and double-check the result.
const DEFAULT_AGENT_TARGETS = Object.freeze([]);
// A generous request ceiling for both targets. The old 30s bound aborted qwen
// (~19s baseline) and any complex agentic task before it could answer, so the
// comparison stayed partial. Five minutes lets complex tasks finish; it stays
// configurable (env / config file) for operators who want a tighter bound.
const DEFAULT_TIMEOUT_MS = 300000;

// Per-agent wall-clock ceiling for the plan-execute-feed loop. Each agent target
// runs as many rounds as it needs until it stops planning or this budget
// elapses — there is no round cap, so a long multi-step task is never cut off
// by an arbitrary count. Twenty-four hours is a generous runaway guard, not a
// practical bound (real tasks finish in minutes). Configurable (env / config
// file) like the request timeout.
const DEFAULT_AGENT_TIME_BUDGET_MS = 24 * 60 * 60 * 1000;

// How the configured targets are run. Sequential is the default so the
// operational order holds (Formal AI answers first, then Qwen double-checks the
// same task); parallel is opt-in for operators who want both at once.
const EXECUTION_MODES = Object.freeze(['sequential', 'parallel']);
const DEFAULT_EXECUTION_MODE = 'sequential';

const TRUTHY = new Set(['1', 'true', 'on', 'yes', 'enabled']);
const FALSY = new Set(['0', 'false', 'off', 'no', 'disabled']);

/**
 * Directory holding the global natural-language configuration.
 * @param {object} env - Environment (process.env)
 * @returns {string}
 */
function configDirectory(env) {
  const base = env.XDG_CONFIG_HOME || path.join(os.homedir(), '.config');
  return path.join(base, 'start-command');
}

/**
 * Path of the global natural-language configuration file.
 * @param {object} env - Environment (process.env)
 * @returns {string}
 */
function configFilePath(env) {
  return path.join(configDirectory(env), 'natural-language.json');
}

/**
 * Interpret a boolean-ish value, falling back when it is absent or unknown.
 * @param {unknown} value - Raw value (string or boolean)
 * @param {boolean} fallback - Value used when `value` is absent/unknown
 * @returns {boolean}
 */
function parseEnabled(value, fallback) {
  if (value === undefined || value === null || value === '') {
    return fallback;
  }
  if (typeof value === 'boolean') {
    return value;
  }
  const normalized = String(value).trim().toLowerCase();
  if (TRUTHY.has(normalized)) {
    return true;
  }
  if (FALSY.has(normalized)) {
    return false;
  }
  return fallback;
}

/**
 * Interpret a comma/space-separated target list, keeping only known targets.
 * @param {unknown} value - Raw value (array or string)
 * @param {string[]} fallback - Targets used when `value` is absent/unknown
 * @returns {string[]}
 */
function parseTargets(value, fallback) {
  if (value === undefined || value === null || value === '') {
    return fallback;
  }
  const list = Array.isArray(value) ? value : String(value).split(/[,\s]+/);
  const targets = list
    .filter((target) => typeof target === 'string')
    .map((target) => target.trim().toLowerCase());
  const known = [
    ...new Set(targets.filter((target) => KNOWN_TARGETS.includes(target))),
  ];
  return known.length > 0 ? known : fallback;
}

/**
 * Interpret a positive request timeout in milliseconds, falling back when it is
 * absent or not a positive finite number.
 * @param {unknown} value - Raw value (string or number)
 * @param {number} fallback - Value used when `value` is absent/invalid
 * @returns {number}
 */
function parseTimeoutMs(value, fallback) {
  if (value === undefined || value === null || value === '') {
    return fallback;
  }
  const parsed = Number(value);
  if (!Number.isFinite(parsed) || parsed <= 0) {
    return fallback;
  }
  return Math.floor(parsed);
}

/**
 * Interpret an execution mode, falling back when it is absent or unknown.
 * @param {unknown} value - Raw value (string)
 * @param {string} fallback - Mode used when `value` is absent/unknown
 * @returns {string} 'sequential' or 'parallel'
 */
function parseExecutionMode(value, fallback) {
  if (value === undefined || value === null || value === '') {
    return fallback;
  }
  const normalized = String(value).trim().toLowerCase();
  return EXECUTION_MODES.includes(normalized) ? normalized : fallback;
}

/**
 * Read the optional JSON config file, tolerating a missing or malformed file.
 * @param {string} file - Config file path
 * @returns {object} Parsed config, or an empty object
 */
function readFileConfig(file) {
  try {
    const parsed = JSON.parse(fs.readFileSync(file, 'utf8'));
    if (
      typeof parsed === 'object' &&
      parsed !== null &&
      !Array.isArray(parsed)
    ) {
      return parsed;
    }
  } catch {
    // A missing or malformed config file simply contributes no overrides.
  }
  return {};
}

/**
 * Load the effective natural-language-mode configuration.
 * @param {object} [env] - Environment (process.env)
 * @returns {{enabled: boolean, targets: string[], agentTargets: string[], logDir: string|null, prDir: string|null, formalAiBaseUrl: string|null, qwenBaseUrl: string|null, timeoutMs: number, agentTimeBudgetMs: number, executionMode: string}}
 */
function loadNaturalLanguageConfig(env = process.env) {
  const fileConfig = readFileConfig(configFilePath(env));
  const setting = (key, fileKey) =>
    env[key] ||
    (typeof fileConfig[fileKey] === 'string' && fileConfig[fileKey]) ||
    null;
  return {
    enabled: parseEnabled(
      env.START_NL_MODE,
      parseEnabled(fileConfig.enabled, false)
    ),
    targets: parseTargets(
      env.START_NL_TARGETS,
      parseTargets(fileConfig.targets, DEFAULT_TARGETS)
    ),
    agentTargets: parseTargets(
      env.START_NL_AGENT_TARGETS,
      parseTargets(fileConfig.agentTargets, DEFAULT_AGENT_TARGETS)
    ),
    logDir: setting('START_NL_LOG_DIR', 'logDir'),
    prDir: setting('START_NL_PR_DIR', 'prDir'),
    formalAiBaseUrl: setting('START_NL_FORMAL_AI_BASE_URL', 'formalAiBaseUrl'),
    qwenBaseUrl: setting('START_NL_QWEN_BASE_URL', 'qwenBaseUrl'),
    timeoutMs: parseTimeoutMs(
      env.START_NL_TIMEOUT_MS,
      parseTimeoutMs(fileConfig.timeoutMs, DEFAULT_TIMEOUT_MS)
    ),
    agentTimeBudgetMs: parseTimeoutMs(
      env.START_NL_AGENT_TIME_BUDGET_MS,
      parseTimeoutMs(fileConfig.agentTimeBudgetMs, DEFAULT_AGENT_TIME_BUDGET_MS)
    ),
    executionMode: parseExecutionMode(
      env.START_NL_EXECUTION_MODE,
      parseExecutionMode(fileConfig.executionMode, DEFAULT_EXECUTION_MODE)
    ),
  };
}

module.exports = {
  KNOWN_TARGETS,
  DEFAULT_TARGETS,
  DEFAULT_AGENT_TARGETS,
  DEFAULT_TIMEOUT_MS,
  DEFAULT_AGENT_TIME_BUDGET_MS,
  EXECUTION_MODES,
  DEFAULT_EXECUTION_MODE,
  configDirectory,
  configFilePath,
  loadNaturalLanguageConfig,
};
