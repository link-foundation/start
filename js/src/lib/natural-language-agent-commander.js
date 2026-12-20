/**
 * Agent-commander routing for natural-language mode (context overflow fix).
 *
 * Agent control is routed through agent-commander (the `start-agent` CLI of
 * the `@link-assistant/agent-commander` package) instead of direct chat
 * completions POSTs: agent-commander owns the connection to the configured
 * models, reads the opencode global config (~/.config/opencode/opencode.json)
 * and applies each connected model's context window, so a qwen request never
 * overflows its context (one round failed at 214035 tokens against the
 * 196608-token limit) while formal-ai keeps essentially unlimited context.
 *
 * Availability: agent-commander is found in this order — the configured
 * override (START_NL_AGENT_COMMANDER / the `agentCommander` config key), the
 * `start-agent` CLI on PATH, then the `@link-assistant/agent-commander`
 * package in node_modules. When none is present the direct-HTTP chat
 * completions path stays the fallback; when one is present every agent round
 * is dispatched through it and falls back to direct HTTP if the dispatch
 * fails.
 *
 * Model limits come from the opencode global config: each provider model may
 * declare `limit: { context, input, output }` (qwen declares context 172032,
 * input 147456, output 49152). A target with declared limits gets a safe
 * request budget in characters — the token ceiling (input, less whatever the
 * context window reserves for output) counted at one character per token,
 * the worst case for JSON and code — so the assembled request always fits the
 * window and the existing compaction phases bound it. Targets without declared
 * limits (formal-ai) are uncapped.
 */

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';

// The npm package and the CLI it installs.
const AGENT_COMMANDER_PACKAGE = '@link-assistant/agent-commander';
const AGENT_COMMANDER_BIN = 'start-agent';

// Install hint reported when agent-commander is not available.
const AGENT_COMMANDER_INSTALL_HINT = `npm install -g ${AGENT_COMMANDER_PACKAGE} (provides the ${AGENT_COMMANDER_BIN} CLI)`;

// Verbose dispatch tracing (diagnostic). The agent-commander dispatch is a
// synchronous spawnSync, so it cannot stream: while a dispatch blocks there is
// no output and nothing on disk shows progress, which makes a slow or stuck
// dispatch indistinguishable from a hang. When START_NL_VERBOSE is set, every
// dispatch appends timestamped start/end entries to a trace file and captures
// the child's stderr to a companion file, so the dispatch stays observable
// while it runs. The trace path is START_NL_VERBOSE_LOG when set, otherwise a
// file under the system temp directory. Tracing is best effort and never
// changes the receipt: with the flag unset the dispatch behaves exactly as before.
function verboseEnabled(env = process.env) {
  const value = env.START_NL_VERBOSE;
  if (value === undefined || value === null || value === '') {
    return false;
  }
  return value !== '0' && value !== 'false';
}

function verboseTracePath(env = process.env) {
  const override = env.START_NL_VERBOSE_LOG;
  if (typeof override === 'string' && override !== '') {
    return override;
  }
  return path.join(os.tmpdir(), 'start-nl-verbose-dispatch.log');
}

function verboseTrace(tracePath, line) {
  if (!tracePath) {
    return;
  }
  try {
    fs.appendFileSync(tracePath, `${new Date().toISOString()} ${line}\n`);
  } catch {
    // Tracing is best effort; it never changes the receipt.
  }
}

// Where the opencode global config lives: ~/.config/opencode/opencode.json.
const OPENCODE_CONFIG_RELATIVE = ['opencode', 'opencode.json'];

/**
 * Path of the opencode global config file: the START_NL_OPENCODE_CONFIG
 * override when set, otherwise ~/.config/opencode/opencode.json.
 * @param {object} [env] - Environment (process.env)
 * @returns {string} The config file path
 */
function opencodeConfigPath(env = process.env) {
  const override = env.START_NL_OPENCODE_CONFIG;
  if (typeof override === 'string' && override !== '') {
    return override;
  }
  return path.join(os.homedir(), '.config', ...OPENCODE_CONFIG_RELATIVE);
}

/**
 * Read the connected model limits from the opencode global config: every
 * provider model that declares `limit: { context, input, output }`, keyed by
 * model name. A missing or malformed file contributes nothing.
 * @param {string} [file] - Config file path (opencodeConfigPath default)
 * @returns {object} Map of model name to {context, input, output}
 */
function readOpenCodeModelLimits(file = opencodeConfigPath()) {
  let parsed;
  try {
    parsed = JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch {
    // A missing or malformed opencode config simply declares no limits.
    return {};
  }
  const limits = {};
  const providers =
    parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed)
      ? parsed.provider
      : null;
  if (providers === null || typeof providers !== 'object') {
    return limits;
  }
  for (const provider of Object.values(providers)) {
    const models =
      provider !== null && typeof provider === 'object'
        ? provider.models
        : null;
    if (models === null || typeof models !== 'object') {
      continue;
    }
    for (const [model, entry] of Object.entries(models)) {
      const limit =
        entry !== null && typeof entry === 'object' ? entry.limit : null;
      if (limit === null || typeof limit !== 'object') {
        continue;
      }
      const numbers = ['context', 'input', 'output'].map((key) => {
        const value = Number(limit[key]);
        return Number.isFinite(value) && value > 0 ? Math.floor(value) : null;
      });
      if (numbers.some((value) => value === null)) {
        continue;
      }
      limits[model] = {
        context: numbers[0],
        input: numbers[1],
        output: numbers[2],
      };
    }
  }
  return limits;
}

/**
 * The token ceiling one target's requests must stay under, from its declared
 * opencode limits: the input limit, and also the context window less the
 * output reserve when both are declared. Targets without declared limits
 * (formal-ai) are essentially unlimited: null.
 * @param {string} target - Target name (qwen / formal-ai)
 * @param {object} limits - Model limits from readOpenCodeModelLimits
 * @returns {number|null} The token ceiling, or null when uncapped
 */
function modelTokenCeiling(target, limits) {
  const limit = limits?.[target];
  if (!limit) {
    return null;
  }
  const ceilings = [limit.input];
  if (limit.context > limit.output) {
    ceilings.push(limit.context - limit.output);
  }
  return Math.min(...ceilings);
}

/**
 * The safe request budget (characters) for one target: the configured budget,
 * tightened to the target's opencode token ceiling counted at one character
 * per token (the worst case for JSON and code), so a qwen request always fits
 * the connected model's context window. Uncapped targets keep the configured
 * budget.
 * @param {string} target - Target name
 * @param {number} configuredBudget - Configured agentContextBudget (characters)
 * @param {object} limits - Model limits from readOpenCodeModelLimits
 * @returns {number} The effective character budget
 */
function effectiveContextBudget(target, configuredBudget, limits) {
  const fallback =
    Number.isFinite(Number(configuredBudget)) && Number(configuredBudget) > 0
      ? Math.floor(Number(configuredBudget))
      : Number.MAX_SAFE_INTEGER;
  const ceiling = modelTokenCeiling(target, limits);
  return ceiling === null ? fallback : Math.min(fallback, ceiling);
}

/**
 * Look for an executable file on PATH.
 * @param {string} name - Executable name
 * @param {string} pathValue - PATH value
 * @returns {string|null} The executable path, or null
 */
function findOnPath(name, pathValue) {
  for (const dir of String(pathValue ?? '').split(path.delimiter)) {
    if (!dir) {
      continue;
    }
    const candidate = path.join(dir, name);
    try {
      fs.accessSync(candidate, fs.constants.X_OK);
      return candidate;
    } catch {
      // Not executable here; keep looking.
    }
  }
  return null;
}

/**
 * Resolve how agent-commander is reached: the configured override first, then
 * the `start-agent` CLI on PATH, then the `@link-assistant/agent-commander`
 * package in node_modules (this package's or the working directory's). When
 * none is present the result reports unavailability and the install hint, and
 * the caller keeps the direct-HTTP fallback.
 * @param {string|object} [source] - A configured bin path, or the environment
 *   (process.env) to read START_NL_AGENT_COMMANDER and PATH from
 * @returns {{available: boolean, bin: string|null, source: string, hint: string}}
 */
function resolveAgentCommander(source = process.env) {
  const env = typeof source === 'object' ? source : process.env;
  const configured =
    typeof source === 'string' && source !== ''
      ? source
      : typeof env.START_NL_AGENT_COMMANDER === 'string' &&
          env.START_NL_AGENT_COMMANDER !== ''
        ? env.START_NL_AGENT_COMMANDER
        : null;
  if (configured) {
    try {
      fs.accessSync(configured, fs.constants.X_OK);
      return {
        available: true,
        bin: configured,
        source: 'config',
        hint: AGENT_COMMANDER_INSTALL_HINT,
      };
    } catch {
      return {
        available: false,
        bin: null,
        source: 'config-missing',
        hint: AGENT_COMMANDER_INSTALL_HINT,
      };
    }
  }
  // The bun wrapper (~/.config/start-command/start-agent-bun) execs the
  // installed start-agent under bun: the CLI crashes under node (its shebang
  // is `env node`), so when the wrapper exists it is preferred over PATH.
  const home =
    typeof env.HOME === 'string' && env.HOME !== '' ? env.HOME : null;
  if (home) {
    const bunWrapper = path.join(
      home,
      '.config',
      'start-command',
      'start-agent-bun'
    );
    try {
      fs.accessSync(bunWrapper, fs.constants.X_OK);
      return {
        available: true,
        bin: bunWrapper,
        source: 'bun-wrapper',
        hint: AGENT_COMMANDER_INSTALL_HINT,
      };
    } catch {
      // No wrapper here; fall through to PATH.
    }
  }
  const onPath = findOnPath(AGENT_COMMANDER_BIN, env.PATH);
  if (onPath) {
    return {
      available: true,
      bin: onPath,
      source: 'cli',
      hint: AGENT_COMMANDER_INSTALL_HINT,
    };
  }
  // The package's own bin directory, then the working directory's.
  const candidates = [
    path.resolve(
      path.dirname(new URL(import.meta.url).pathname),
      '..',
      AGENT_COMMANDER_PACKAGE
    ),
    path.join(process.cwd(), 'node_modules', AGENT_COMMANDER_PACKAGE),
  ];
  for (const dir of candidates) {
    const bin = path.join(dir, 'bin', AGENT_COMMANDER_BIN);
    try {
      fs.accessSync(bin, fs.constants.X_OK);
      return {
        available: true,
        bin,
        source: 'package',
        hint: AGENT_COMMANDER_INSTALL_HINT,
      };
    } catch {
      // Not installed here; try the next candidate.
    }
  }
  return {
    available: false,
    bin: null,
    source: 'none',
    hint: AGENT_COMMANDER_INSTALL_HINT,
  };
}

/**
 * Dispatch one agent round through agent-commander: the assembled request is
 * handed to the CLI as JSON on stdin and its JSON stdout becomes the receipt.
 * The receipt keeps the direct-HTTP shape ({ok, status, body, error}) so the
 * agent loop and the logs are identical whichever path served the round.
 * @param {{bin: string}} commander - Resolved agent-commander (resolveAgentCommander)
 * @param {string} target - Target model name
 * @param {Array<object>} messages - The bounded request messages
 * @param {object} [options] - Options
 * @param {number} [options.timeoutMs] - Dispatch time limit
 * @param {Array<object>} [options.tools] - Advertised tool set
 * @param {string} [options.toolChoice] - Tool choice
 * @param {object} [options.env] - Environment variables declared for the target
 * @returns {object} Receipt {ok, status, body, error}
 */
function dispatchViaAgentCommander(commander, target, messages, options = {}) {
  const { timeoutMs, tools, toolChoice, env } = options;
  const payload = { model: target, messages };
  if (Array.isArray(tools) && tools.length > 0) {
    payload.tools = tools;
    payload.tool_choice = toolChoice || 'auto';
  }
  if (env !== undefined && env !== null && Object.keys(env).length > 0) {
    payload.env = { ...env };
  }
  // Verbose dispatch tracing: record the start, capture the child's stderr to a
  // companion file so a blocking dispatch stays observable while it runs, then
  // record the end with the outcome and elapsed time.
  const verbose = verboseEnabled();
  const tracePath = verbose ? verboseTracePath() : null;
  const stderrPath = verbose ? `${tracePath}.${target}.stderr` : null;
  if (verbose) {
    verboseTrace(
      tracePath,
      `dispatch:start target=${target} bin=${commander.bin} payloadBytes=${Buffer.byteLength(JSON.stringify(payload))} timeoutMs=${timeoutMs}`
    );
  }
  const startedAt = Date.now();
  let result;
  let capturedStderr = null;
  try {
    if (verbose) {
      // Route the child's stderr to a file descriptor so its progress is visible
      // during the run (spawnSync captures it otherwise, hiding a blocked child).
      const stderrFd = fs.openSync(stderrPath, 'w');
      try {
        result = spawnSync(commander.bin, ['--model', target, '--json'], {
          input: JSON.stringify(payload),
          encoding: 'utf8',
          timeout: timeoutMs,
          maxBuffer: 32 * 1024 * 1024,
          stdio: ['pipe', 'pipe', stderrFd],
        });
      } finally {
        fs.closeSync(stderrFd);
      }
      try {
        capturedStderr = fs.readFileSync(stderrPath, 'utf8');
      } catch {
        capturedStderr = result.stderr;
      }
    } else {
      result = spawnSync(commander.bin, ['--model', target, '--json'], {
        input: JSON.stringify(payload),
        encoding: 'utf8',
        timeout: timeoutMs,
        maxBuffer: 32 * 1024 * 1024,
      });
    }
  } catch (error) {
    if (verbose) {
      verboseTrace(
        tracePath,
        `dispatch:throw target=${target} error=${error.message}`
      );
    }
    return { ok: false, status: null, body: '', error: error.message };
  }
  if (verbose) {
    verboseTrace(
      tracePath,
      `dispatch:end target=${target} status=${result.status} spawnError=${result.error ? result.error.message : 'none'} durationMs=${Date.now() - startedAt}`
    );
  }
  const body = result.stdout ?? '';
  // The child's stderr is the error source; under verbose tracing it was captured
  // to a file (spawnSync leaves result.stderr empty), so read it back here.
  const stderrText = capturedStderr ?? result.stderr ?? '';
  if (result.error) {
    return { ok: false, status: null, body, error: result.error.message };
  }
  if (result.status !== 0) {
    return {
      ok: false,
      status: result.status,
      body,
      error: (stderrText || '').trim() || `exit ${result.status}`,
    };
  }
  return { ok: true, status: result.status, body, error: null };
}

/**
 * Dispatch one agent round: through agent-commander when it is available, and
 * through the direct-HTTP chat completions post only as the fallback — when
 * agent-commander is unavailable, or when its dispatch fails. The poster may
 * be sync or async; the receipt keeps the direct-HTTP shape ({ok, status,
 * body, error}) either way.
 * @param {{available: boolean, bin: string|null}} commander - Resolved agent-commander
 * @param {Function} postMessages - Direct-HTTP poster (postChatMessages)
 * @param {string} baseUrl - Target base URL (fallback path)
 * @param {string} target - Target model name
 * @param {Array<object>} messages - The bounded request messages
 * @param {object} [options] - Request options (timeoutMs, tools, toolChoice, env)
 * @returns {object} Receipt {ok, status, body, error}
 */
function dispatchAgentRound(
  commander,
  postMessages,
  baseUrl,
  target,
  messages,
  options
) {
  if (!commander?.available) {
    return postMessages(baseUrl, target, messages, options);
  }
  const receipt = dispatchViaAgentCommander(
    commander,
    target,
    messages,
    options
  );
  if (receipt.ok) {
    // The dispatch ran through agent-commander: the target executed its own
    // agentic work internally (opencode), so its tool calls are not visible to
    // the caller's loop. Mark the receipt delegated so the verdict judges the
    // settled answer instead of demanding tool calls this loop cannot see.
    return { ...receipt, delegated: true };
  }
  // The dispatch failed: the direct-HTTP path is the fallback for this round.
  return postMessages(baseUrl, target, messages, options);
}

export {
  AGENT_COMMANDER_PACKAGE,
  AGENT_COMMANDER_BIN,
  AGENT_COMMANDER_INSTALL_HINT,
  dispatchAgentRound,
  dispatchViaAgentCommander,
  effectiveContextBudget,
  findOnPath,
  modelTokenCeiling,
  opencodeConfigPath,
  readOpenCodeModelLimits,
  resolveAgentCommander,
  verboseEnabled,
  verboseTrace,
  verboseTracePath,
};
