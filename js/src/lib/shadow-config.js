/**
 * Global shadow-mode configuration for start-command (issue #284).
 *
 * Shadow mode mirrors each task through configured AI targets (formal-ai and/or
 * qwen) with a saved log per target, into a configurable folder that can be
 * turned into a pull request. It is configured globally — through a config file
 * and/or environment — rather than as a one-time per-call flag, so the user does
 * not retype symbols on every invocation.
 *
 * Precedence: environment variables win over the config file, which wins over
 * the built-in defaults.
 */

const fs = require('fs');
const os = require('os');
const path = require('path');
const { stripComments } = require('links-notation');
const { decode } = require('lino-objects-codec');

const KNOWN_TARGETS = Object.freeze(['formal-ai', 'qwen']);
const DEFAULT_TARGETS = Object.freeze(['formal-ai', 'qwen']);

const TRUTHY = new Set(['1', 'true', 'on', 'yes', 'enabled']);
const FALSY = new Set(['0', 'false', 'off', 'no', 'disabled']);

/**
 * Directory holding the global shadow configuration.
 * @param {object} env - Environment (process.env)
 * @returns {string}
 */
function configDirectory(env) {
  const base = env.XDG_CONFIG_HOME || path.join(os.homedir(), '.config');
  return path.join(base, 'start-command');
}

/**
 * Path of the global shadow configuration file.
 * @param {object} env - Environment (process.env)
 * @returns {string}
 */
function configFilePath(env) {
  return path.join(configDirectory(env), 'shadow.lino');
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
 * Read an optional readable Links Notation object. Keep diagnostics free of
 * raw file content, which can include private paths and endpoint credentials.
 */
function readFileConfig(file, report) {
  let notation;
  try {
    notation = fs.readFileSync(file, 'utf8');
  } catch (error) {
    if (error.code !== 'ENOENT') {
      report?.('[shadow] could not read shadow.lino');
    }
    return {};
  }

  try {
    const parsed = decode({
      notation: stripComments(notation),
      readableOnly: true,
      rejectDuplicateKeys: true,
      maxDepth: 8,
    });
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      return parsed;
    }
  } catch {
    // Report the kind of failure without printing parser data.
  }
  report?.(
    '[shadow] invalid shadow.lino; expected a readable Links Notation object'
  );
  return {};
}

/**
 * Load the effective shadow-mode configuration.
 * @param {object} [env] - Environment (process.env)
 * @param {Function} [report] - Optional configuration diagnostic sink
 * @returns {{enabled: boolean, targets: string[], logDir: string|null, prDir: string|null, formalAiBaseUrl: string|null, qwenBaseUrl: string|null}}
 */
function loadShadowConfig(env = process.env, report) {
  const fileConfig = readFileConfig(configFilePath(env), report);
  const setting = (key, fileKey) =>
    env[key] ||
    (typeof fileConfig[fileKey] === 'string' && fileConfig[fileKey]) ||
    null;
  return {
    enabled: parseEnabled(
      env.START_SHADOW_MODE,
      parseEnabled(fileConfig.enabled, false)
    ),
    targets: parseTargets(
      env.START_SHADOW_TARGETS,
      parseTargets(fileConfig.targets, DEFAULT_TARGETS)
    ),
    logDir: setting('START_SHADOW_LOG_DIR', 'logDir'),
    prDir: setting('START_SHADOW_PR_DIR', 'prDir'),
    formalAiBaseUrl: setting(
      'START_SHADOW_FORMAL_AI_BASE_URL',
      'formalAiBaseUrl'
    ),
    qwenBaseUrl: setting('START_SHADOW_QWEN_BASE_URL', 'qwenBaseUrl'),
  };
}

module.exports = {
  KNOWN_TARGETS,
  DEFAULT_TARGETS,
  configDirectory,
  configFilePath,
  loadShadowConfig,
};
