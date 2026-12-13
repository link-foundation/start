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

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Parser } from 'links-notation';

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
 * Read the optional shadow definition. Keep diagnostics free of
 * raw file content, which can include private paths and endpoint credentials.
 */
function readFileConfig(file, report) {
  let notation;
  try {
    notation = new globalThis.TextDecoder('utf-8', {
      fatal: true,
      ignoreBOM: true,
    }).decode(fs.readFileSync(file));
  } catch (error) {
    if (error.code !== 'ENOENT') {
      report?.('[shadow] could not read shadow.lino');
    }
    return new Map();
  }

  try {
    const [root, ...extra] = new Parser({ maxDepth: 8 }).parse(notation);
    if (root?.id === 'shadow' && extra.length === 0) {
      const settings = new Map();
      const isReference = (link) =>
        link.id !== null && link.values.length === 0;
      for (const { id, values } of root.values) {
        let key;
        let value;
        if (id === 'targets' && values.every(isReference)) {
          key = id;
          value = values.map((target) => target.id);
        } else if (
          id === null &&
          values.length === 2 &&
          values.every(isReference)
        ) {
          [key, value] = values.map((reference) => reference.id);
        } else {
          throw new Error('Expected a key and value');
        }
        if (settings.has(key)) {
          throw new Error('Duplicate setting');
        }
        settings.set(key, value);
      }
      return settings;
    }
  } catch {
    // Report the kind of failure without printing parser data.
  }
  report?.('[shadow] invalid shadow.lino; expected a shadow: definition');
  return new Map();
}

/**
 * Load the effective shadow-mode configuration.
 * @param {object} [env] - Environment (process.env)
 * @param {Function} [report] - Optional configuration diagnostic sink
 * @returns {{enabled: boolean, targets: string[], logDir: string|null, prDir: string|null, formalAiBaseUrl: string|null, qwenBaseUrl: string|null}}
 */
function loadShadowConfig(env = process.env, report) {
  const fileConfig = readFileConfig(configFilePath(env), report);
  const setting = (key, fileKey) => env[key] || fileConfig.get(fileKey) || null;
  return {
    enabled: parseEnabled(
      env.START_SHADOW_MODE,
      parseEnabled(fileConfig.get('enabled'), false)
    ),
    targets: parseTargets(
      env.START_SHADOW_TARGETS,
      parseTargets(fileConfig.get('targets'), DEFAULT_TARGETS)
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

export {
  KNOWN_TARGETS,
  DEFAULT_TARGETS,
  configDirectory,
  configFilePath,
  loadShadowConfig,
};
