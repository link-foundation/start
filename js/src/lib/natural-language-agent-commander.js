/**
 * Agent-commander routing for natural-language mode (context overflow fix).
 *
 * Agent control is routed through agent-commander (the `start-agent` CLI of
 * the `agent-commander` package) instead of direct chat
 * completions POSTs: agent-commander owns the connection to the configured
 * models, reads the opencode global config (~/.config/opencode/opencode.json)
 * and applies each connected model's context window, so a qwen request never
 * overflows its context (one round failed at 214035 tokens against the
 * 196608-token limit) while formal-ai keeps essentially unlimited context.
 *
 * Availability: agent-commander is found in this order — the configured
 * override (START_NL_AGENT_COMMANDER / the `agentCommander` config key), the
 * `start-agent` CLI on PATH, then the `agent-commander`
 * package in node_modules. When none is present the direct-HTTP chat
 * completions path stays the fallback; when one is present every agent round
 * is dispatched through it. HTTP fallback only covers launch failures.
 *
 * Model limits come from the opencode global config: each provider model may
 * declare `limit: { context, input, output }` (qwen declares context 172032,
 * input 147456, output 49152). A target with declared limits gets a safe
 * request budget in characters — the token ceiling (input, less whatever the
 * context window reserves for output) counted at one character per token,
 * the worst case for JSON and code — so the assembled request always fits the
 * window and the existing compaction phases bound it. Targets without declared
 * limits (formal-ai) are uncapped. The pi target dispatches through the pi
 * tool with a model pattern resolved against ~/.pi/agent/models.json, whose
 * `contextWindow` / `maxTokens` bound its requests the same way.
 */

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { ProcessRunner } from 'command-stream/process-runner';
import { DEFAULT_TIMEOUT_MS, agentToolFor } from './natural-language-config.js';

// The npm package and the CLI it installs.
const AGENT_COMMANDER_PACKAGE = 'agent-commander';
const AGENT_COMMANDER_BIN = 'start-agent';

// Install hint reported when agent-commander is not available.
const AGENT_COMMANDER_INSTALL_HINT = `npm install -g ${AGENT_COMMANDER_PACKAGE} (provides the ${AGENT_COMMANDER_BIN} CLI)`;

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

// Where the pi model definitions live: ~/.pi/agent/models.json.
const PI_MODELS_RELATIVE = ['.pi', 'agent', 'models.json'];

// The thinking levels a pi `:<thinking>` model-pattern suffix may carry.
const PI_THINKING_SUFFIX = /:(?:off|minimal|low|medium|high|xhigh|max)$/;

/**
 * Path of the pi model definitions: the START_NL_PI_MODELS override when set,
 * otherwise ~/.pi/agent/models.json.
 * @param {object} [env] - Environment (process.env)
 * @returns {string} The models file path
 */
function piModelsPath(env = process.env) {
  const override = env.START_NL_PI_MODELS;
  if (typeof override === 'string' && override !== '') {
    return override;
  }
  return path.join(os.homedir(), ...PI_MODELS_RELATIVE);
}

/**
 * Read the model limits from the pi model definitions: every provider and
 * every model id that declares `contextWindow` / `maxTokens`, so a pi target
 * gets a bounded request budget even though opencode declares nothing for it.
 * A provider entry is the conservative aggregate of its models (smallest
 * context window, largest output reserve); each model id is keyed separately
 * for bare-id patterns. pi declares no separate input limit: the input fits
 * the context window. A missing or malformed file contributes nothing.
 * @param {string} [file] - Models file path (piModelsPath default)
 * @returns {object} Map of provider name / model id to {context, input, output}
 */
function readPiModelLimits(file = piModelsPath()) {
  let parsed;
  try {
    parsed = JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch {
    // A missing or malformed pi models file simply declares no limits.
    return {};
  }
  const providers =
    parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed)
      ? parsed.providers
      : null;
  if (providers === null || typeof providers !== 'object') {
    return {};
  }
  const limits = {};
  for (const [provider, entry] of Object.entries(providers)) {
    const models =
      entry !== null && typeof entry === 'object' ? entry.models : null;
    if (!Array.isArray(models) || models.length === 0) {
      continue;
    }
    let context = null;
    let output = null;
    for (const model of models) {
      const window = Number(model?.contextWindow);
      const maxTokens = Number(model?.maxTokens);
      if (
        Number.isFinite(window) &&
        window > 0 &&
        (context === null || window < context)
      ) {
        context = Math.floor(window);
      }
      if (
        Number.isFinite(maxTokens) &&
        maxTokens > 0 &&
        (output === null || maxTokens > output)
      ) {
        output = Math.floor(maxTokens);
      }
    }
    if (context === null || output === null) {
      continue;
    }
    limits[provider] = { context, input: context, output };
    for (const model of models) {
      const id = typeof model?.id === 'string' ? model.id.trim() : '';
      const modelWindow = Number(model?.contextWindow);
      const modelOutput = Number(model?.maxTokens);
      if (
        id !== '' &&
        Number.isFinite(modelWindow) &&
        modelWindow > 0 &&
        Number.isFinite(modelOutput) &&
        modelOutput > 0
      ) {
        limits[id] = {
          context: Math.floor(modelWindow),
          input: Math.floor(modelWindow),
          output: Math.floor(modelOutput),
        };
      }
    }
  }
  return limits;
}

/**
 * The token ceiling one pi model pattern's requests must stay under: the
 * pattern's provider (or bare id) looked up in the pi limits, the context
 * window less the output reserve when both are declared. An unknown provider
 * falls back to the conservative ceiling of every pi model; with no pi limits
 * at all the target is uncapped: null.
 * @param {string|null} pattern - The pi `--model` pattern (may carry :<thinking>)
 * @param {object} piLimits - Model limits from readPiModelLimits
 * @returns {number|null} The token ceiling, or null when uncapped
 */
function piModelCeiling(pattern, piLimits) {
  const base = String(pattern ?? '')
    .trim()
    .replace(PI_THINKING_SUFFIX, '');
  if (base === '') {
    return null;
  }
  const slash = base.indexOf('/');
  const provider = slash === -1 ? base : base.slice(0, slash);
  let limit = piLimits?.[provider];
  if (!limit && slash !== -1) {
    limit = piLimits?.[base.slice(slash + 1)];
  }
  if (!limit) {
    const entries = Object.values(piLimits ?? {});
    if (entries.length === 0) {
      return null;
    }
    const context = Math.min(...entries.map((entry) => entry.context));
    const output = Math.max(...entries.map((entry) => entry.output));
    limit = { context, input: context, output };
  }
  const ceilings = [limit.input];
  if (limit.context > limit.output) {
    ceilings.push(limit.context - limit.output);
  }
  return Math.min(...ceilings);
}

/**
 * The safe request budget (characters) for one target: the configured budget,
 * tightened to the target's token ceiling counted at one character per token
 * (the worst case for JSON and code), so a request always fits the connected
 * model's context window. The pi target's ceiling comes from the pi model
 * definitions and its dispatched model pattern; opencode targets keep their
 * declared opencode limits. Uncapped targets keep the configured budget.
 * @param {string} target - Target name
 * @param {number} configuredBudget - Configured agentContextBudget (characters)
 * @param {object} limits - Model limits from readOpenCodeModelLimits
 * @param {object} [piLimits] - Model limits from readPiModelLimits (pi targets)
 * @param {string|null} [pattern] - The dispatched pi model pattern (pi targets)
 * @returns {number} The effective character budget
 */
function effectiveContextBudget(
  target,
  configuredBudget,
  limits,
  piLimits = null,
  pattern = null
) {
  const fallback =
    Number.isFinite(Number(configuredBudget)) && Number(configuredBudget) > 0
      ? Math.floor(Number(configuredBudget))
      : Number.MAX_SAFE_INTEGER;
  const ceiling =
    agentToolFor(target) === 'pi'
      ? piModelCeiling(pattern, piLimits)
      : modelTokenCeiling(target, limits);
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
    for (const suffix of process.platform === 'win32'
      ? ['.exe', '.cmd', '.bat', '']
      : ['']) {
      const candidate = path.resolve(dir, name + suffix);
      try {
        fs.accessSync(candidate, fs.constants.X_OK);
        return candidate;
      } catch {
        // Not executable here; keep looking.
      }
    }
  }
  return null;
}

/**
 * Resolve how agent-commander is reached: the configured override first, then
 * the `start-agent` CLI on PATH, then the `agent-commander`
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
        bin: path.resolve(configured),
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
      path.dirname(fileURLToPath(import.meta.url)),
      '../../node_modules',
      AGENT_COMMANDER_PACKAGE
    ),
    path.join(process.cwd(), 'node_modules', AGENT_COMMANDER_PACKAGE),
  ];
  for (const dir of candidates) {
    const bin = path.join(dir, 'bin', 'start-agent.mjs');
    try {
      fs.accessSync(bin, fs.constants.R_OK);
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

// ProcessRunner owns timeout, abort, escalation and pipe draining. Its normal
// exit leaves daemons alone. For managed agents, also close the private POSIX
// group after a successful or failed leader exit. Never signal an individual
// PID after it has exited or search for processes by executable name.
async function closeOwnedGroup(pid) {
  if (process.platform === 'win32' || !Number.isInteger(pid) || pid <= 1) {
    return;
  }
  try {
    process.kill(-pid, 'SIGTERM');
    await delay(150);
    process.kill(-pid, 'SIGKILL');
  } catch (error) {
    if (error.code !== 'ESRCH') {
      throw error;
    }
  }
}

function commandSpec(file, args, env) {
  if (/\.[cm]?js$/i.test(file)) {
    return { mode: 'exec', file: process.execPath, args: [file, ...args] };
  }
  if (process.platform === 'win32' && /\.(cmd|bat)$/i.test(file)) {
    // cmd scripts cannot be spawned as executables. Pass each quoted value
    // via a single environment expansion so spaces, & and % survive intact.
    const argv = [file, ...args].map((value, i) => {
      if (/["\r\n]/.test(value)) {
        throw new Error('Invalid batch argument');
      }
      const key = `START_NL_ARG_${i}`;
      env[key] = `"${value}"`;
      return `%${key}%`;
    });
    return {
      mode: 'exec',
      file: 'cmd.exe',
      args: ['/d', '/v:off', '/c', ...argv],
    };
  }
  return { mode: 'exec', file, args };
}

// The supervisor joins its own unnamed job *before* launching the command.
// Its non-inheritable handle closes on normal exit, timeout or cancellation,
// so even a short-lived .cmd shim cannot orphan its descendants. The script
// is constant; user data never enters PowerShell source.
const WINDOWS_JOB = String.raw`
$ErrorActionPreference = 'Stop'
Add-Type -TypeDefinition @'
using System;
using System.Runtime.InteropServices;
public static class OwnedJob {
  [DllImport("kernel32.dll", SetLastError=true)]
  public static extern IntPtr CreateJobObject(IntPtr attributes, string name);
  [DllImport("kernel32.dll", SetLastError=true)]
  public static extern bool SetInformationJobObject(IntPtr job, int kind, byte[] info, int size);
  [DllImport("kernel32.dll", SetLastError=true)]
  public static extern bool AssignProcessToJobObject(IntPtr job, IntPtr process);
  public static void Attach() {
    IntPtr job = CreateJobObject(IntPtr.Zero, null);
    // JOBOBJECT_EXTENDED_LIMIT_INFORMATION.BasicLimitInformation.LimitFlags
    byte[] limits = new byte[IntPtr.Size == 8 ? 144 : 112];
    BitConverter.GetBytes(0x2000).CopyTo(limits, 16); // KILL_ON_JOB_CLOSE
    if (job == IntPtr.Zero || !SetInformationJobObject(job, 9, limits, limits.Length)
        || !AssignProcessToJobObject(job, System.Diagnostics.Process.GetCurrentProcess().Handle))
      throw new System.ComponentModel.Win32Exception(Marshal.GetLastWin32Error());
  }
}
'@
[OwnedJob]::Attach()
$info = New-Object System.Diagnostics.ProcessStartInfo
$info.FileName = $env:START_NL_JOB_FILE
$info.Arguments = $env:START_NL_JOB_ARGS
$info.UseShellExecute = $false
$child = [System.Diagnostics.Process]::Start($info)
try { $child.WaitForExit(); exit $child.ExitCode } finally { $child.Dispose() }
`;

function windowsJob(spec, env) {
  env.START_NL_JOB_FILE = spec.file;
  // Standard Windows argv quoting. For batch shims only fixed /c options
  // and environment placeholders reach cmd.exe; the prompt stays on stdin.
  env.START_NL_JOB_ARGS = spec.args
    .map((arg) =>
      /[\s"]/.test(arg) || !arg
        ? `"${arg.replace(/(\\*)"/g, '$1$1\\"').replace(/(\\+)$/, '$1$1')}"`
        : arg
    )
    .join(' ');
  return {
    mode: 'exec',
    file: 'powershell.exe',
    args: [
      '-NoProfile',
      '-NonInteractive',
      '-EncodedCommand',
      Buffer.from(WINDOWS_JOB, 'utf16le').toString('base64'),
    ],
  };
}

// One pair of listeners for all concurrent agents. Restore the host's signal
// behavior after reaping children. A host with its own listeners owns exit.
const activeAgents = new Set();
let pendingSignal = null;
function interruptAgents(signal) {
  if (process.listenerCount(signal) === 1) {
    pendingSignal = signal;
  }
  for (const abort of activeAgents) {
    abort();
  }
}
function observeAgent(abort) {
  if (!activeAgents.size) {
    process.on('SIGINT', interruptAgents);
    process.on('SIGTERM', interruptAgents);
  }
  activeAgents.add(abort);
  return () => {
    activeAgents.delete(abort);
    if (!activeAgents.size) {
      process.off('SIGINT', interruptAgents);
      process.off('SIGTERM', interruptAgents);
      if (pendingSignal) {
        const received = pendingSignal;
        pendingSignal = null;
        // Let dispatch's finally block reclaim the private prompt first.
        globalThis.setImmediate(() => process.kill(process.pid, received));
      }
    }
  };
}

async function runAgentProcess(
  file,
  args,
  {
    cwd,
    env,
    input = 'ignore',
    timeoutMs = DEFAULT_TIMEOUT_MS,
    agentCleanup = true,
    agentMaxOutputBytes = 32 * 1024 * 1024,
    stderrPath,
    signal,
  }
) {
  if (signal?.aborted) {
    return { status: null, error: 'agent aborted', stdout: '', stderr: '' };
  }
  const childEnv = { ...process.env, ...env, START_NL_MODE: '0' };
  const spec = commandSpec(file, args, childEnv);
  const owned =
    agentCleanup && process.platform === 'win32'
      ? windowsJob(spec, childEnv)
      : spec;
  const runner = new ProcessRunner(owned, {
    cwd,
    env: childEnv,
    stdin: input,
    timeout: timeoutMs,
    interruption: 'caller',
    capture: false,
    mirror: false,
    windowsDetached: false,
    killGrace: 250,
  });
  const chunks = { stdout: [], stderr: [] };
  let bytes = 0;
  let overflow = false;
  for (const stream of Object.keys(chunks)) {
    runner.on(stream, (chunk) => {
      if (overflow) {
        return;
      }
      bytes += chunk.length;
      if (bytes > agentMaxOutputBytes) {
        overflow = true;
        runner.kill();
        return;
      }
      chunks[stream].push(chunk);
      if (stream === 'stderr' && stderrPath) {
        try {
          fs.appendFileSync(stderrPath, chunk, { mode: 0o600 });
        } catch {
          // Diagnostics are optional.
        }
      }
    });
  }
  let result;
  let aborted = false;
  const abort = () => {
    aborted = true;
    runner.kill();
  };
  const release = observeAgent(abort);
  // Own this listener until exit (link-foundation/command-stream#274).
  signal?.addEventListener('abort', abort, { once: true });
  try {
    result = await runner;
  } finally {
    try {
      if (!result) {
        runner.kill();
      }
      await runner.waitForExit();
      if (agentCleanup || aborted || result?.timedOut || overflow) {
        await closeOwnedGroup(runner.pid);
      }
    } finally {
      signal?.removeEventListener('abort', abort);
      release();
    }
  }
  const error = overflow
    ? 'agent output too large'
    : result.timedOut
      ? `command timed out after ${timeoutMs}ms`
      : aborted
        ? 'agent aborted'
        : (result.error?.message ?? null);
  return {
    status: error ? null : result.code,
    launchFailed: !runner.pid && !aborted && !result.timedOut && !overflow,
    pid: runner.pid,
    timedOut: result.timedOut,
    error,
    stdout: Buffer.concat(chunks.stdout).toString('utf8'),
    stderr: Buffer.concat(chunks.stderr).toString('utf8'),
  };
}

// Published start-agent uses a prompt file and --result-json. Older custom
// bridges accept a chat-completions envelope on stdin and return a planner
// response. Native tool_calls describe completed work and must never replay.
function nativeProtocol(commander, protocol = 'auto') {
  if (protocol !== 'auto') {
    return protocol === 'native';
  }
  return ['package', 'cli'].includes(commander.source);
}

// The original response stays in the raw appendix. Match tools by id because
// completion order can differ from call order (agent-commander #97).
function completedTools(body) {
  const results = JSON.parse(body).tool_results ?? [];
  const byId = new Map();
  for (const result of Array.isArray(results) ? results : []) {
    const { tool_call_id: id, status, output } = result ?? {};
    if (typeof id !== 'string' || !id) {
      continue;
    }
    byId.set(id, {
      ok: status === 'completed',
      output:
        typeof output === 'string'
          ? output
          : JSON.stringify(output ?? status ?? null),
    });
  }
  return (id) =>
    byId.get(id) ?? { ok: false, output: 'tool result unavailable' };
}

async function dispatchViaAgentCommander(
  commander,
  target,
  messages,
  options = {}
) {
  const {
    timeoutMs = DEFAULT_TIMEOUT_MS,
    tools,
    toolChoice,
    env,
    cwd = process.cwd(),
    agentModel = null,
  } = options;
  const native = nativeProtocol(commander, options.agentCommanderProtocol);
  // The tool one target dispatches through (formal-ai/qwen -> opencode,
  // pi -> pi) and the model reference it carries: the declared model pattern
  // when one is set, otherwise the target name (the historical shape).
  const tool = agentToolFor(target);
  const model =
    typeof agentModel === 'string' && agentModel !== '' ? agentModel : target;
  const tracePath = verboseEnabled() ? verboseTracePath() : null;
  const stderrPath = tracePath
    ? `${tracePath}.${target.replace(/[^\w-]/g, '_')}.stderr`
    : null;
  const startedAt = Date.now();
  let promptDir;
  try {
    let args;
    let input;
    if (native) {
      promptDir = fs.mkdtempSync(path.join(os.tmpdir(), 'start-agent-'));
      const prompt = path.join(promptDir, 'prompt.txt');
      fs.writeFileSync(
        prompt,
        messages.map(({ content }) => content).join('\n\n'),
        { mode: 0o600 }
      );
      args = [
        '--tool',
        tool,
        '--model',
        model,
        '--working-directory',
        path.resolve(cwd),
        '--prompt-file',
        prompt,
        '--result-json',
        '--timeout-ms',
        String(timeoutMs),
      ];
      if (options.agentCleanup !== false) {
        args.push('--close-timeout-ms', '1000');
      }
    } else {
      const payload = { model, messages };
      // The wrapper route needs the deadline: the pi tool collects a receipt
      // and its default result wait is 60000ms, so the request timeout rides
      // along and the wrapper carries it into the pi invocation.
      if (Number.isFinite(timeoutMs) && timeoutMs > 0) {
        payload.timeoutMs = timeoutMs;
      }
      if (Array.isArray(tools) && tools.length) {
        payload.tools = tools;
        payload.tool_choice = toolChoice || 'auto';
      }
      if (env && Object.keys(env).length) {
        payload.env = { ...env };
      }
      input = JSON.stringify(payload);
      args = ['--model', model, '--json'];
    }
    verboseTrace(
      tracePath,
      `dispatch:start target=${target} bin=${commander.bin} timeoutMs=${timeoutMs}`
    );
    const result = await runAgentProcess(commander.bin, args, {
      ...options,
      cwd,
      input,
      stderrPath,
      env: native ? env : undefined,
    });
    const { status, stdout: body, stderr, error } = result;
    verboseTrace(
      tracePath,
      `dispatch:end target=${target} pid=${result.pid} status=${status} timedOut=${result.timedOut} durationMs=${Date.now() - startedAt}`
    );
    if (error || status !== 0) {
      return {
        ok: false,
        status,
        body,
        error: error || stderr.trim() || `exit ${status}`,
        ...(result.launchFailed ? { launchFailed: true } : {}),
      };
    }
    let response;
    try {
      response = JSON.parse(body);
    } catch {
      return { ok: false, status, body, error: 'invalid agent response' };
    }
    if (!response?.choices?.[0]?.message && !native) {
      return { ok: false, status, body, error: 'missing assistant response' };
    }
    if (native || Array.isArray(response?.tool_results)) {
      if (
        !response.success ||
        response.status !== 'settled' ||
        !response.choices?.[0]?.message
      ) {
        return {
          ok: false,
          status,
          body,
          error: response.error_type || 'agent did not settle',
        };
      }
      return { ok: true, status, body, error: null, native: true };
    }
    return { ok: true, status, body, error: null };
  } catch (error) {
    verboseTrace(
      tracePath,
      `dispatch:throw target=${target} error=${error.message}`
    );
    return { ok: false, status: null, body: '', error: error.message };
  } finally {
    if (promptDir) {
      fs.rmSync(promptDir, { recursive: true, force: true });
    }
  }
}

/**
 * Dispatch one agent round: through agent-commander when it is available, and
 * through the direct-HTTP chat completions post only as the fallback — when
 * agent-commander is unavailable or cannot launch. The poster may
 * be sync or async; the receipt keeps the direct-HTTP shape ({ok, status,
 * body, error}) either way.
 * @param {{available: boolean, bin: string|null}} commander - Resolved agent-commander
 * @param {Function} postMessages - Direct-HTTP poster (postChatMessages)
 * @param {string} baseUrl - Target base URL (fallback path)
 * @param {string} target - Target model name
 * @param {Array<object>} messages - The bounded request messages
 * @param {object} [options] - Request options (timeoutMs, tools, toolChoice,
 *   env, agentModel)
 * @returns {object} Receipt {ok, status, body, error}
 */
async function dispatchAgentRound(
  commander,
  postMessages,
  baseUrl,
  target,
  messages,
  options
) {
  if (options?.signal?.aborted) {
    return { ok: false, status: null, body: '', error: 'agent aborted' };
  }
  if (
    !commander?.available ||
    (path.isAbsolute(commander.bin) && !fs.existsSync(commander.bin))
  ) {
    return postMessages(baseUrl, target, messages, options);
  }
  const receipt = await dispatchViaAgentCommander(
    commander,
    target,
    messages,
    options
  );
  if (options?.signal?.aborted || receipt.error === 'agent aborted') {
    return receipt;
  }
  if (receipt.ok) {
    // A text-only bridge may omit historical tools entirely.
    return {
      ...receipt,
      delegated: true,
    };
  }
  // Once a CLI has started, retrying can duplicate edits or commands.
  return receipt.launchFailed
    ? postMessages(baseUrl, target, messages, options)
    : receipt;
}

export {
  AGENT_COMMANDER_PACKAGE,
  AGENT_COMMANDER_BIN,
  AGENT_COMMANDER_INSTALL_HINT,
  completedTools,
  dispatchAgentRound,
  dispatchViaAgentCommander,
  effectiveContextBudget,
  findOnPath,
  modelTokenCeiling,
  opencodeConfigPath,
  piModelCeiling,
  piModelsPath,
  readOpenCodeModelLimits,
  readPiModelLimits,
  resolveAgentCommander,
  runAgentProcess,
  verboseEnabled,
  verboseTrace,
  verboseTracePath,
};
