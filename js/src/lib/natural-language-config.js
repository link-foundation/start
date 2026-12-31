/**
 * Global natural-language-mode configuration for start-command (issue #284).
 *
 * Natural language mode is the multi-agent form of `$`: each task is passed to
 * the configured AI targets (formal-ai, qwen and/or pi) with a saved log per
 * target, into a configurable folder that can be turned into a pull request.
 * It is configured globally — through a config file and/or environment —
 * rather than as a one-time per-call flag, so the user does not retype symbols
 * on every invocation.
 *
 * Precedence: environment variables win over the config file, which wins over
 * the built-in defaults.
 */

import fs from 'node:fs';
import { Parser } from 'links-notation';
import os from 'node:os';
import path from 'node:path';

const KNOWN_TARGETS = Object.freeze(['formal-ai', 'qwen', 'pi']);
const DEFAULT_TARGETS = Object.freeze(['formal-ai', 'qwen']);
// Which targets execute the task instead of only answering it. Agent targets
// get the agentic tool set advertised: the target plans tool calls that
// natural language mode runs in the working directory and feeds back, so
// `$ <task>` does the work. Opt-in (empty default) because the shared golden
// contract pins the plain question-answering request shape; operators enable
// execution via the `agentTargets` config key or START_NL_AGENT_TARGETS.
// Plain targets (e.g. Qwen) answer and double-check the result.
const DEFAULT_AGENT_TARGETS = Object.freeze([]);

// Which agent-commander tool drives each agent target. The formal-ai and qwen
// targets run through the opencode tool (their names are opencode model keys);
// the pi target runs through the pi tool, whose --model pattern resolves
// against ~/.pi/agent/models.json (provider/id plus an optional :<thinking>
// suffix). Unknown targets default to opencode, the historical tool.
const AGENT_COMMANDER_TOOLS = Object.freeze({
  'formal-ai': 'opencode',
  qwen: 'opencode',
  pi: 'pi',
});
// A generous request ceiling for both targets. The old 30s bound aborted qwen
// (~19s baseline) and any complex agentic task before it could answer, so the
// comparison stayed partial. Five minutes lets complex tasks finish; it stays
// configurable (env / config file) for operators who want a tighter bound.
const DEFAULT_TIMEOUT_MS = 300000;

// Per-agent wall-clock ceiling for the plan-execute-feed loop. Each agent target
// runs as many rounds as it needs until it stops planning, this budget elapses,
// or the hard round cap (maxRounds, below) is reached. Twenty-four hours is a
// generous runaway guard, not a practical bound (real tasks finish in minutes).
// Configurable (env / config file) like the request timeout.
const DEFAULT_AGENT_TIME_BUDGET_MS = 24 * 60 * 60 * 1000;

// Optional hard cap on the rounds one agent target may plan in a single run.
// By default it is unlimited (null): the loop keeps planning until the target
// settles or the wall-clock budget elapses, and auto-compaction bounds context
// growth, so a long task can continue indefinitely. Operators can still set a
// finite cap via the `maxRounds` config key or START_NL_MAX_ROUNDS to bound a
// runaway planner; when set, the loop stops at that many rounds.
const DEFAULT_MAX_ROUNDS = null;

// Whether the next target's request carries a compact trace of what the
// previous agent target did (executed tool calls, final answer, failures), so
// it does not recheck work already done. Off by default: the shared golden
// contract pins the plain request shape; operators enable it via the
// `handoffTrace` config key or START_NL_HANDOFF_TRACE. Only agent-target
// traces are handed off; plain receipts stay as they are.
const DEFAULT_HANDOFF_TRACE = false;

// Whether the completed run is followed by a summary of the work done (what
// ran, the results, and any failures), so the caller gets a short recap without
// reading every receipt. Off by default; operators enable it via the
// `summarize` config key or START_NL_SUMMARIZE.
const DEFAULT_SUMMARIZE = false;

// How the final summary prints. 'plain' (default) is plain text: no markdown
// formatting and no timeline spine prefix, so every summary line is two
// symbols shorter than the spine-prefixed rendering. 'markdown' keeps the
// markdown formatting of the summary text. Configurable via the `summaryFormat`
// config key or START_NL_SUMMARY_FORMAT.
const SUMMARY_FORMATS = Object.freeze(['plain', 'markdown']);
const DEFAULT_SUMMARY_FORMAT = 'plain';

// Whether the summary lines carry the timeline spine prefix (`│ `). Off by
// default so the summary prints as bare lines; operators opt in via the
// `summarySpine` config key or START_NL_SUMMARY_SPINE.
const DEFAULT_SUMMARY_SPINE = false;

// Safe input budget (characters) for one summarization request. The recursive
// map-reduce summarization keeps every request under this budget so the
// summarizing agent never fails on big content: content over the budget is
// split into parts at whole message and command boundaries and each part is
// summarized separately. Twelve thousand characters stays well under the
// agent context window even with the instruction and system prompt overhead.
// Configurable via the `summaryInputBudget` config key or
// START_NL_SUMMARY_INPUT_BUDGET.
const DEFAULT_SUMMARY_INPUT_BUDGET = 12000;

// Safe request budget (characters) for one executing-agent round. The agent
// loop resends the whole dialog every round, so a long task grows the request
// until the target refuses it: one qwen round failed at 196917 tokens against
// its 196608-token limit. The assembled request is kept under this budget —
// older tool results are compacted and older reasoning dropped, the system
// message, the handoff trace, the task prompt and the most recent rounds are
// never dropped. At roughly three to four characters per token, 240000
// characters is about 60000–80000 tokens: comfortably under a typical
// 200k-token window with room for the tool schemas and the target's answer.
// Configurable via the `agentContextBudget` config key or
// START_NL_AGENT_CONTEXT_BUDGET.
const DEFAULT_AGENT_CONTEXT_BUDGET = 240000;

// Base part count for the map step: content over the budget splits into 2
// parts by default, escalating to 4 parts when the content is over four
// budgets and 8 parts when it is over eight budgets. Configurable via the
// `summaryParts` config key or START_NL_SUMMARY_PARTS.
const DEFAULT_SUMMARY_PARTS = 2;

// Transport for the summarization chain: 'agent-commander' (the default)
// routes every summarization request through the start-agent CLI, which owns
// the connection to the configured models, exactly like the agentic path.
// 'http' posts directly to the target's chat completions endpoint. Direct
// HTTP is never the default: it stays available as this explicit opt-in
// (`summaryTransport` / START_NL_SUMMARY_TRANSPORT) and as the automatic
// fallback when agent-commander is unavailable or cannot launch.
const SUMMARY_TRANSPORTS = Object.freeze(['agent-commander', 'http']);
const DEFAULT_SUMMARY_TRANSPORT = 'agent-commander';

// How the console timeline is drawn. 'single' (default) is the current
// one-layer timeline built on the output-blocks.js helpers; 'nested' restores
// the git-log-graph style renderer: a bar spine with branch connectors, the
// session header on the bar, tool call lines on a branch, each result one
// level deeper under a nested connector, speech indented, and an elbow
// footer carrying the verdict. Rendering only — receipts and logs are the
// same either way.
const TIMELINE_STYLES = Object.freeze(['single', 'nested']);
const DEFAULT_TIMELINE_STYLE = 'single';

// Whether console call/result lines embed raw JSON. False (default) renders
// human-readable lines with no raw JSON: shell calls show the command string,
// file calls the path, other tools their most meaningful argument value, and
// results the plain first line of stdout/stderr from the JSON receipt (the
// exit-code note stays on failure), truncated near 200 characters. True keeps
// the raw JSON rendering. Receipts, log files and handoff behavior are
// byte-identical either way.
const DEFAULT_EMBED_JSON = false;

// Per-target environment variables. Each target may declare an `env` object of
// environment variables (for example formal-ai granting workspace permissions
// via FORMAL_AI_INSTALL_GRANT=workspace), sent to the target with its chat
// request so the target's server-side work runs with those permissions.
// Validated: every key must be a non-empty string and every value a string;
// invalid entries are dropped rather than sent. The config-level default is
// empty; the shipped operational defaults live in DEFAULT_TARGET_GRANTS: even
// with no config file present, formal-ai is granted full workspace permissions
// per the mandate that both agents get all permissions by default, and qwen
// needs no environment variables because its tool permissions are granted
// client-side. A target that declares its own env replaces its default grant
// entirely with the declared values.
const DEFAULT_TARGET_ENV = Object.freeze({});

// Per-target shipped default grants, applied by targetEnvFor when the config
// declares no entry for the target. Frozen and exported so tests pin it.
const DEFAULT_TARGET_GRANTS = Object.freeze({
  'formal-ai': Object.freeze({ FORMAL_AI_INSTALL_GRANT: 'workspace' }),
});

// Configurable system prompts for the agents. Each target (formal-ai, qwen
// and pi) may declare an `executing` system prompt (sent when the target runs
// the task) and a `summarizing` system prompt (sent when the target
// summarizes in the summarization chain), via the `agentSystemPrompts`
// config structure:
//   agentSystemPrompts: {
//     formalAi: { executing: '...', summarizing: '...' },
//     qwen: { executing: '...', summarizing: '...' },
//     pi: { executing: '...', summarizing: '...' },
//   }
// Environment overrides (env wins over the config file):
//   START_NL_FORMAL_AI_EXECUTING_SYSTEM_PROMPT
//   START_NL_FORMAL_AI_SUMMARIZING_SYSTEM_PROMPT
//   START_NL_QWEN_EXECUTING_SYSTEM_PROMPT
//   START_NL_QWEN_SUMMARIZING_SYSTEM_PROMPT
//   START_NL_PI_EXECUTING_SYSTEM_PROMPT
//   START_NL_PI_SUMMARIZING_SYSTEM_PROMPT
// Defaults are empty strings, so with nothing declared the request shape is
// byte-identical to before (no system message is sent).
const DEFAULT_AGENT_SYSTEM_PROMPTS = Object.freeze({
  formalAi: Object.freeze({ executing: '', summarizing: '' }),
  qwen: Object.freeze({ executing: '', summarizing: '' }),
  pi: Object.freeze({ executing: '', summarizing: '' }),
});

// Per-target agent model patterns: a target may carry the model reference its
// agent tool resolves itself, instead of the target name. The pi tool resolves
// `provider/id` plus an optional `:<thinking>` suffix against
// ~/.pi/agent/models.json, so a pi target declares thinking-enabled patterns
// per provider:
//   agentModels: {
//     pi: { 'formal-ai': 'formal-ai/formal-ai:high', qwen: 'qwen/<model>:high' },
//   }
// An entry is either a single pattern string or a map of provider name to
// pattern (an array of patterns is tolerated as a list); agentModelsFor yields
// every declared pattern in declaration order, and each pattern is dispatched
// separately with its own session block, trace handoff and budget. Config-file
// only (like targetEnv); the default is empty, so targets without an entry
// dispatch with their target name as the model, exactly as before.
const DEFAULT_AGENT_MODELS = Object.freeze({});

// Slug conventions shared by the config module (the truncation marker) and the
// mode module's task-folder naming, kept together so the two stay pinned to
// the same convention.
const SLUG_BYTE_LIMIT = 255;
const TRUNCATION_MARKER = '-_-';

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
function configFilePath(env, format = 'lino') {
  return path.join(configDirectory(env), `natural-language.${format}`);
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
 * Interpret a positive whole number (character counts, part counts), falling
 * back when it is absent or not a positive finite number.
 * @param {unknown} value - Raw value (string or number)
 * @param {number} fallback - Value used when `value` is absent/invalid
 * @returns {number}
 */
function parsePositiveInt(value, fallback) {
  if (value === undefined || value === null || value === '') {
    return fallback;
  }
  const parsed = Number(value);
  if (!Number.isSafeInteger(Math.floor(parsed)) || parsed < 1) {
    return fallback;
  }
  return Math.floor(parsed);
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
  if (!Number.isSafeInteger(Math.floor(parsed)) || parsed < 1) {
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
 * Interpret a timeline style, falling back when it is absent or unknown.
 * @param {unknown} value - Raw value (string)
 * @param {string} fallback - Style used when `value` is absent/unknown
 * @returns {string} 'single' or 'nested'
 */
function parseTimelineStyle(value, fallback) {
  if (value === undefined || value === null || value === '') {
    return fallback;
  }
  const normalized = String(value).trim().toLowerCase();
  return TIMELINE_STYLES.includes(normalized) ? normalized : fallback;
}

/**
 * Validate a per-target `env` declaration: an object of string keys to string
 * values. Keys are trimmed and kept in declaration order; entries that are not
 * a non-empty string key paired with a string value are dropped. Absent or
 * invalid declarations fall back to the given default (empty).
 * @param {unknown} value - Raw declaration (object, or undefined/null)
 * @param {object} [fallback] - Value used when `value` is absent/invalid
 * @returns {object} The validated environment variable map
 */
function parseTargetEnv(value, fallback = DEFAULT_TARGET_ENV) {
  if (value === undefined || value === null || typeof value !== 'object') {
    return fallback;
  }
  if (Array.isArray(value)) {
    return fallback;
  }
  const env = {};
  let accepted = 0;
  for (const [rawKey, rawValue] of Object.entries(value)) {
    const key = String(rawKey ?? '').trim();
    if (key === '' || typeof rawValue !== 'string') {
      continue;
    }
    env[key] = rawValue;
    accepted += 1;
  }
  return accepted > 0 ? env : { ...fallback };
}

/**
 * Interpret a summary format, falling back when it is absent or unknown.
 * @param {unknown} value - Raw value (string)
 * @param {string} fallback - Format used when `value` is absent/unknown
 * @returns {string} 'plain' or 'markdown'
 */
function parseSummaryFormat(value, fallback) {
  if (value === undefined || value === null || value === '') {
    return fallback;
  }
  const normalized = String(value).trim().toLowerCase();
  return SUMMARY_FORMATS.includes(normalized) ? normalized : fallback;
}

/**
 * Interpret a summary transport, falling back when it is absent or unknown.
 * @param {unknown} value - Raw value (string)
 * @param {string} fallback - Transport used when `value` is absent/unknown
 * @returns {string} 'agent-commander' or 'http'
 */
function parseSummaryTransport(value, fallback) {
  const normalized = String(value ?? '')
    .trim()
    .toLowerCase();
  return SUMMARY_TRANSPORTS.includes(normalized) ? normalized : fallback;
}

/**
 * Normalize the `agentSystemPrompts` declaration: formalAi and qwen each
 * paired with an object of `executing` and `summarizing` prompt strings.
 * Non-string prompts fall back to the empty default; a target whose
 * declaration is not an object contributes the empty defaults. Absent or
 * invalid declarations fall back entirely to the empty defaults.
 * @param {unknown} value - Raw `agentSystemPrompts` declaration
 * @returns {object} Map of config key (formalAi/qwen) to its prompts
 */
function parseAgentSystemPrompts(value) {
  const prompts = {};
  const declared =
    value !== undefined &&
    value !== null &&
    typeof value === 'object' &&
    !Array.isArray(value)
      ? value
      : {};
  for (const key of Object.keys(DEFAULT_AGENT_SYSTEM_PROMPTS)) {
    const entry = declared[key];
    const source =
      entry !== null && typeof entry === 'object' && !Array.isArray(entry)
        ? entry
        : {};
    prompts[key] = {
      executing:
        typeof source.executing === 'string'
          ? source.executing
          : DEFAULT_AGENT_SYSTEM_PROMPTS[key].executing,
      summarizing:
        typeof source.summarizing === 'string'
          ? source.summarizing
          : DEFAULT_AGENT_SYSTEM_PROMPTS[key].summarizing,
    };
  }
  return prompts;
}

// Scalar fields are two references. Named lists hold target names and
// nested definitions describe per-target environment and prompt maps.
function linoSettings(links) {
  const fields = new Map();
  const isRef = (field) => field.id !== null && field.values.length === 0;
  for (const { id, values } of links) {
    let key = id;
    let value;
    if (id === null && values.length === 2 && values.every(isRef)) {
      [key, value] = values.map((field) => field.id);
    } else if (
      ['targets', 'agentTargets'].includes(id) &&
      values.every(isRef)
    ) {
      value = values.map((field) => field.id);
    } else if (id && values.length && values.every((child) => !isRef(child))) {
      value = linoSettings(values);
    } else {
      throw new Error('Invalid setting');
    }
    if (fields.has(key)) {
      throw new Error('Duplicate setting');
    }
    fields.set(key, value);
  }
  return Object.fromEntries(fields);
}

function readFileConfig(env) {
  const report = (message) => {
    if (parseEnabled(env.START_VERBOSE, false)) {
      console.error(`[natural-language] ${message}`);
    }
  };
  let source;
  try {
    source = new globalThis.TextDecoder('utf-8', {
      fatal: true,
      ignoreBOM: true,
    }).decode(fs.readFileSync(configFilePath(env)));
  } catch (error) {
    if (error.code !== 'ENOENT') {
      report('could not read natural-language.lino');
      return {};
    }
    // Compatibility with JSON configurations from earlier builds. Only an
    // absent primary file permits fallback, never an invalid definition.
    try {
      const json = JSON.parse(
        fs.readFileSync(configFilePath(env, 'json'), 'utf8')
      );
      return json && typeof json === 'object' && !Array.isArray(json)
        ? json
        : {};
    } catch (jsonError) {
      if (jsonError.code !== 'ENOENT') {
        report('invalid natural-language.json');
      }
      return {};
    }
  }
  try {
    const [root, ...extra] = new Parser({ maxDepth: 8 }).parse(source);
    if (root?.id === 'natural-language' && extra.length === 0) {
      return linoSettings(root.values);
    }
  } catch {
    // File contents may contain private paths and endpoint credentials.
  }
  report(
    'invalid natural-language.lino; expected a natural-language: definition'
  );
  return {};
}

function commanderProtocol(value, fallback = 'auto') {
  const protocol = String(value ?? '')
    .trim()
    .toLowerCase();
  return ['auto', 'native', 'stdin'].includes(protocol) ? protocol : fallback;
}

/**
 * Load the effective natural-language-mode configuration.
 * @param {object} [env] - Environment (process.env)
 * @returns {{enabled: boolean, targets: string[], agentTargets: string[], logDir: string|null, prDir: string|null, formalAiBaseUrl: string|null, qwenBaseUrl: string|null, timeoutMs: number, agentTimeBudgetMs: number, maxRounds: number|null, executionMode: string, handoffTrace: boolean, summarize: boolean, summaryFormat: string, summarySpine: boolean, summaryTransport: string, timelineStyle: string, embedJson: boolean, agentContextBudget: number, targetEnv: object, agentModels: object, agentSystemPrompts: object}}
 */
function loadNaturalLanguageConfig(env = process.env) {
  const fileConfig = readFileConfig(env);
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
    agentCommander: setting('START_NL_AGENT_COMMANDER', 'agentCommander'),
    agentCommanderProtocol: commanderProtocol(
      env.START_NL_AGENT_COMMANDER_PROTOCOL,
      commanderProtocol(fileConfig.agentCommanderProtocol)
    ),
    agentCleanup: parseEnabled(
      env.START_NL_AGENT_CLEANUP,
      parseEnabled(fileConfig.agentCleanup, true)
    ),
    agentMaxOutputBytes: parsePositiveInt(
      env.START_NL_AGENT_MAX_OUTPUT_BYTES,
      parsePositiveInt(fileConfig.agentMaxOutputBytes, 32 * 1024 * 1024)
    ),
    agentHistoryBytes: parsePositiveInt(
      env.START_NL_AGENT_HISTORY_BYTES,
      parsePositiveInt(fileConfig.agentHistoryBytes, 32 * 1024 * 1024)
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
    maxRounds: parsePositiveInt(
      env.START_NL_MAX_ROUNDS,
      parsePositiveInt(fileConfig.maxRounds, DEFAULT_MAX_ROUNDS)
    ),
    executionMode: parseExecutionMode(
      env.START_NL_EXECUTION_MODE,
      parseExecutionMode(fileConfig.executionMode, DEFAULT_EXECUTION_MODE)
    ),
    handoffTrace: parseEnabled(
      env.START_NL_HANDOFF_TRACE,
      parseEnabled(fileConfig.handoffTrace, DEFAULT_HANDOFF_TRACE)
    ),
    summarize: parseEnabled(
      env.START_NL_SUMMARIZE,
      parseEnabled(fileConfig.summarize, DEFAULT_SUMMARIZE)
    ),
    summaryFormat: parseSummaryFormat(
      env.START_NL_SUMMARY_FORMAT,
      parseSummaryFormat(fileConfig.summaryFormat, DEFAULT_SUMMARY_FORMAT)
    ),
    summarySpine: parseEnabled(
      env.START_NL_SUMMARY_SPINE,
      parseEnabled(fileConfig.summarySpine, DEFAULT_SUMMARY_SPINE)
    ),
    agentContextBudget: parsePositiveInt(
      env.START_NL_AGENT_CONTEXT_BUDGET,
      parsePositiveInt(
        fileConfig.agentContextBudget,
        DEFAULT_AGENT_CONTEXT_BUDGET
      )
    ),
    summaryInputBudget: parsePositiveInt(
      env.START_NL_SUMMARY_INPUT_BUDGET,
      parsePositiveInt(
        fileConfig.summaryInputBudget,
        DEFAULT_SUMMARY_INPUT_BUDGET
      )
    ),
    summaryParts: parsePositiveInt(
      env.START_NL_SUMMARY_PARTS,
      parsePositiveInt(fileConfig.summaryParts, DEFAULT_SUMMARY_PARTS)
    ),
    summaryTransport: parseSummaryTransport(
      env.START_NL_SUMMARY_TRANSPORT,
      parseSummaryTransport(
        fileConfig.summaryTransport,
        DEFAULT_SUMMARY_TRANSPORT
      )
    ),
    timelineStyle: parseTimelineStyle(
      env.START_NL_TIMELINE_STYLE,
      parseTimelineStyle(fileConfig.timelineStyle, DEFAULT_TIMELINE_STYLE)
    ),
    embedJson: parseEnabled(
      env.START_NL_EMBED_JSON,
      parseEnabled(fileConfig.embedJson, DEFAULT_EMBED_JSON)
    ),
    targetEnv: parseTargetEnvMap(fileConfig.targetEnv),
    agentModels: parseAgentModels(fileConfig.agentModels),
    agentSystemPrompts: resolveAgentSystemPrompts(
      env,
      fileConfig.agentSystemPrompts
    ),
  };
}

/**
 * Turn a task into a kebab-case folder name ('list me files' -> 'list-me-files').
 * The name is kept in full unless it would exceed the 255-byte filename limit;
 * then the leading and trailing words are kept, the middle is omitted, and the
 * omission is marked with '-_-'.
 * @param {string} request - Task text
 * @returns {string}
 */
function slugifyRequest(request) {
  const text = request === undefined || request === null ? '' : String(request);
  const slug = text
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '');
  if (slug.length === 0) {
    return 'task';
  }
  if (/^(con|prn|aux|nul|com[1-9]|lpt[1-9])$/.test(slug)) {
    return `task-${slug}`;
  }
  if (Buffer.byteLength(slug, 'utf8') <= SLUG_BYTE_LIMIT) {
    return slug;
  }
  return slugTruncated(slug);
}

/**
 * Shorten an over-long slug to the 255-byte filename limit by keeping the
 * leading and trailing words and omitting the middle, marked with '-_-'.
 * @param {string} slug - kebab-case slug over the byte limit
 * @returns {string} the shortened slug
 */
function slugTruncated(slug) {
  const words = slug.split('-');
  // Even one-letter words and separators cost four bytes per pair.
  const pairs = Math.min(
    Math.floor(words.length / 2),
    Math.ceil(SLUG_BYTE_LIMIT / 4)
  );
  for (let keep = pairs; keep > 0; keep -= 1) {
    const candidate = `${words.slice(0, keep).join('-')}${TRUNCATION_MARKER}${words.slice(words.length - keep).join('-')}`;
    if (Buffer.byteLength(candidate, 'utf8') <= SLUG_BYTE_LIMIT) {
      return candidate;
    }
  }
  const limit = SLUG_BYTE_LIMIT - TRUNCATION_MARKER.length;
  return Buffer.from(slug, 'utf8').subarray(0, limit).toString('utf8');
}

/**
 * Normalize the config file's per-target env map: a target name paired with an
 * object of environment variables. Targets whose declaration is not an object
 * are dropped, and each kept declaration is validated entry by entry.
 * @param {unknown} value - Raw `targetEnv` declaration (object or anything else)
 * @returns {object} Map of target name to its validated environment variables
 */
function parseTargetEnvMap(value) {
  if (value === undefined || value === null || typeof value !== 'object') {
    return {};
  }
  if (Array.isArray(value)) {
    return {};
  }
  const map = {};
  for (const [rawTarget, declared] of Object.entries(value)) {
    const target = String(rawTarget ?? '')
      .trim()
      .toLowerCase();
    if (target === '') {
      continue;
    }
    map[target] = parseTargetEnv(declared);
  }
  return map;
}

/**
 * Resolve the effective agent system prompts: the config-file declaration
 * (validated) with the per-field environment overrides applied on top (env
 * wins over the config file). A non-empty environment string replaces the
 * declared prompt for that target and role; an absent one keeps it.
 * @param {object} env - Environment (process.env)
 * @param {unknown} fileValue - Raw `agentSystemPrompts` config-file value
 * @returns {object} Map of config key (formalAi/qwen) to its prompts
 */
function resolveAgentSystemPrompts(env, fileValue) {
  const prompts = parseAgentSystemPrompts(fileValue);
  const overrides = [
    ['formalAi', 'executing', 'START_NL_FORMAL_AI_EXECUTING_SYSTEM_PROMPT'],
    ['formalAi', 'summarizing', 'START_NL_FORMAL_AI_SUMMARIZING_SYSTEM_PROMPT'],
    ['qwen', 'executing', 'START_NL_QWEN_EXECUTING_SYSTEM_PROMPT'],
    ['qwen', 'summarizing', 'START_NL_QWEN_SUMMARIZING_SYSTEM_PROMPT'],
    ['pi', 'executing', 'START_NL_PI_EXECUTING_SYSTEM_PROMPT'],
    ['pi', 'summarizing', 'START_NL_PI_SUMMARIZING_SYSTEM_PROMPT'],
  ];
  for (const [key, role, variable] of overrides) {
    const value = env[variable];
    if (typeof value === 'string' && value !== '') {
      prompts[key][role] = value;
    }
  }
  return prompts;
}

/**
 * The agent-commander tool one target dispatches through: the mapped tool for
 * the target (formal-ai and qwen -> opencode, pi -> pi), opencode for unknown
 * targets (the historical tool).
 * @param {string} target - Target name
 * @returns {string} The agent-commander tool name
 */
function agentToolFor(target) {
  return AGENT_COMMANDER_TOOLS[target] ?? 'opencode';
}

/**
 * The system prompt one target declares for one role ('executing' or
 * 'summarizing'), or the empty string when the target declares none. The
 * target names map to the config keys: formal-ai -> formalAi, pi -> pi,
 * qwen -> qwen.
 * @param {string} target - Target name
 * @param {string} role - 'executing' or 'summarizing'
 * @param {object} config - Natural-language configuration
 * @returns {string} The declared system prompt (possibly empty)
 */
function agentSystemPromptFor(target, role, config) {
  const key =
    target === 'formal-ai' ? 'formalAi' : target === 'pi' ? 'pi' : 'qwen';
  const prompts = config?.agentSystemPrompts;
  const entry =
    prompts !== undefined && prompts !== null && typeof prompts === 'object'
      ? prompts[key]
      : null;
  const prompt = entry?.[role];
  return typeof prompt === 'string' ? prompt : '';
}

/**
 * Normalize the config file's per-target model-pattern map: a known target
 * name paired with either a single pattern string or a map of provider name to
 * pattern string. Unknown targets and empty or non-string entries are dropped;
 * a target whose declaration yields no pattern contributes nothing. Absent or
 * invalid declarations fall back to the empty default.
 * @param {unknown} value - Raw `agentModels` declaration (object or anything else)
 * @returns {object} Map of target name to its pattern (string or provider map)
 */
function parseAgentModels(value) {
  if (
    value === undefined ||
    value === null ||
    typeof value !== 'object' ||
    Array.isArray(value)
  ) {
    return {};
  }
  const models = {};
  for (const [rawTarget, declared] of Object.entries(value)) {
    const target = String(rawTarget ?? '')
      .trim()
      .toLowerCase();
    if (!KNOWN_TARGETS.includes(target)) {
      continue;
    }
    if (typeof declared === 'string') {
      const pattern = declared.trim();
      if (pattern !== '') {
        models[target] = pattern;
      }
      continue;
    }
    if (
      declared !== null &&
      typeof declared === 'object' &&
      !Array.isArray(declared)
    ) {
      const patterns = {};
      for (const [rawProvider, rawPattern] of Object.entries(declared)) {
        const provider = String(rawProvider ?? '').trim();
        if (provider === '' || typeof rawPattern !== 'string') {
          continue;
        }
        const pattern = rawPattern.trim();
        if (pattern !== '') {
          patterns[provider] = pattern;
        }
      }
      if (Object.keys(patterns).length > 0) {
        models[target] = patterns;
      }
    }
  }
  return models;
}

/**
 * The model pattern one target dispatches with, or null when it declares none
 * (the target name is used as the model, as before). A string entry is the
 * pattern; a provider map contributes its first declared pattern. The dispatch
 * loop uses agentModelsFor to dispatch every declared pattern separately; this
 * stays the first-pattern accessor.
 * @param {string} target - Target name
 * @param {object} config - Natural-language configuration
 * @returns {string|null} The model pattern, or null
 */
function agentModelFor(target, config) {
  const declared = config?.agentModels;
  if (
    declared === undefined ||
    declared === null ||
    typeof declared !== 'object'
  ) {
    return null;
  }
  const entry = declared[target];
  if (typeof entry === 'string') {
    return entry === '' ? null : entry;
  }
  if (entry !== null && typeof entry === 'object' && !Array.isArray(entry)) {
    for (const pattern of Object.values(entry)) {
      if (typeof pattern === 'string' && pattern !== '') {
        return pattern;
      }
    }
  }
  return null;
}

/**
 * Every model pattern one target dispatches with, in declaration order: a
 * string entry yields a single-element array, an array entry yields its
 * filtered entries (the non-empty strings), and a provider map yields its
 * values in declaration order. A target that declares no patterns (or a
 * malformed declaration) yields the empty array, so the dispatch loop runs the
 * target once with the target name as the model, exactly as before. Each
 * pattern the loop receives is dispatched separately: its own run, session
 * block, trace handoff and budget.
 * @param {string} target - Target name
 * @param {object} config - Natural-language configuration
 * @returns {string[]} The model patterns (possibly empty)
 */
function agentModelsFor(target, config) {
  const declared = config?.agentModels;
  if (
    declared === undefined ||
    declared === null ||
    typeof declared !== 'object'
  ) {
    return [];
  }
  const entry = declared[target];
  if (typeof entry === 'string') {
    return entry === '' ? [] : [entry];
  }
  if (Array.isArray(entry)) {
    return entry.filter(
      (pattern) => typeof pattern === 'string' && pattern !== ''
    );
  }
  if (entry !== null && typeof entry === 'object') {
    return Object.values(entry).filter(
      (pattern) => typeof pattern === 'string' && pattern !== ''
    );
  }
  return [];
}

/**
 * The validated environment variables one target declares, empty when the
 * target declares none. Only the config file declares target env (it is not an
 * environment-variable override), so no target ever inherits the host's
 * environment implicitly.
 * @param {string} target - Target name
 * @param {object} config - Natural-language configuration
 * @returns {object} The target's environment variables (possibly empty)
 */
function targetEnvFor(target, config) {
  const declared = config?.targetEnv;
  if (
    declared === undefined ||
    declared === null ||
    typeof declared !== 'object' ||
    !Object.prototype.hasOwnProperty.call(declared, target)
  ) {
    return { ...(DEFAULT_TARGET_GRANTS[target] || {}) };
  }
  return parseTargetEnv(declared[target]);
}

/**
 * Endpoint URL for a target (formal-ai / qwen), or null when unconfigured.
 * Shared by the execution and summarization chains so both resolve the
 * target the same way.
 * @param {string} target - Target name
 * @param {object} config - Natural-language configuration
 * @returns {string|null} The base URL, or null
 */
function targetBaseUrl(target, config) {
  if (target === 'formal-ai') {
    return config.formalAiBaseUrl;
  }
  return target === 'qwen' ? config.qwenBaseUrl : null;
}

export {
  KNOWN_TARGETS,
  SLUG_BYTE_LIMIT,
  TRUNCATION_MARKER,
  DEFAULT_TARGETS,
  DEFAULT_AGENT_TARGETS,
  AGENT_COMMANDER_TOOLS,
  DEFAULT_TIMEOUT_MS,
  DEFAULT_AGENT_TIME_BUDGET_MS,
  DEFAULT_MAX_ROUNDS,
  DEFAULT_HANDOFF_TRACE,
  DEFAULT_TIMELINE_STYLE,
  DEFAULT_EMBED_JSON,
  DEFAULT_TARGET_ENV,
  DEFAULT_TARGET_GRANTS,
  SUMMARY_FORMATS,
  DEFAULT_SUMMARY_FORMAT,
  DEFAULT_SUMMARY_SPINE,
  DEFAULT_SUMMARY_INPUT_BUDGET,
  DEFAULT_SUMMARY_PARTS,
  SUMMARY_TRANSPORTS,
  DEFAULT_SUMMARY_TRANSPORT,
  DEFAULT_AGENT_CONTEXT_BUDGET,
  DEFAULT_AGENT_SYSTEM_PROMPTS,
  DEFAULT_AGENT_MODELS,
  TIMELINE_STYLES,
  EXECUTION_MODES,
  DEFAULT_EXECUTION_MODE,
  configDirectory,
  configFilePath,
  parseTargetEnv,
  parseTargetEnvMap,
  parseAgentModels,
  parseAgentSystemPrompts,
  resolveAgentSystemPrompts,
  agentSystemPromptFor,
  agentToolFor,
  agentModelFor,
  agentModelsFor,
  loadNaturalLanguageConfig,
  slugifyRequest,
  slugTruncated,
  targetBaseUrl,
  targetEnvFor,
};
