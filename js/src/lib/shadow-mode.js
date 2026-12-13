/**
 * Shadow-mode execution for start-command (issue #284).
 *
 * Mirrors a task through the configured targets (formal-ai and/or qwen), saving
 * one log per target into a per-task folder named from the task itself. A single
 * collection folder holds one folder per task; each holds the prompt as Markdown
 * and a log subfolder per target, so usage data accumulates in a tidy structure
 * that can be turned into a pull request. Each target is called through its
 * OpenAI-compatible chat completions endpoint when one is configured; when no
 * endpoint is available the task is still recorded so usage data accumulates.
 */

const fs = require('fs');
const path = require('path');

const { AbortController, setTimeout, clearTimeout } = globalThis;

const DEFAULT_CHAT_PATH = '/chat/completions';
const DEFAULT_MODEL = 'formal-ai';
const MAX_NAME_LENGTH = 255;
const LONG_NAME_MARKER = '-_-';

/**
 * Current timestamp in the start log format.
 * @returns {string}
 */
function timestamp() {
  return new Date().toISOString().replace('T', ' ').substring(0, 23);
}

/**
 * Filesystem-safe timestamp used in log file names.
 * @returns {string}
 */
function fileStamp() {
  return new Date().toISOString().replace(/[:.]/g, '-');
}

/**
 * Resolve the single collection folder shadow logs are written to.
 * @param {object} config - Shadow configuration
 * @param {string} cwd - Working directory
 * @returns {string}
 */
function resolveLogDir(config, cwd) {
  if (config.logDir) {
    return config.logDir;
  }
  return path.join(cwd, '.start-shadow');
}

/**
 * Turn a task into a kebab-case folder name ('list me files' -> 'list-me-files').
 * The name is used as-is unless it would exceed the filesystem's per-component
 * limit (MAX_NAME_LENGTH). Then the leading and trailing words are kept, the
 * middle words are omitted and '-_-' marks the gap ('super long task ... must go
 * to' becomes 'super-long-task-_-must-go-to').
 * @param {string} request - Task text
 * @returns {string}
 */
function slugifyRequest(request) {
  const text = request === undefined || request === null ? '' : String(request);
  const words = text
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter((word) => word.length > 0);
  if (words.length === 0) {
    return 'task';
  }
  const slug = words.join('-');
  if (slug.length <= MAX_NAME_LENGTH) {
    return slug;
  }
  return collapseOverLongName(words);
}

/**
 * Keep the leading and trailing words of an over-long name, omit the middle and
 * join the halves with '-_-'. Falls back to a hard slice when a single word is
 * longer than the budget or the halves would overlap, so the result never
 * exceeds MAX_NAME_LENGTH.
 * @param {string[]} words - Kebab-case words of the task
 * @returns {string}
 */
function collapseOverLongName(words) {
  const budget = MAX_NAME_LENGTH - LONG_NAME_MARKER.length;
  const headBudget = Math.floor(budget / 2);
  const tailBudget = budget - headBudget;

  const head = [];
  let headLength = 0;
  for (const word of words) {
    const extra = headLength === 0 ? word.length : word.length + 1;
    if (headLength + extra > headBudget) {
      break;
    }
    head.push(word);
    headLength += extra;
  }

  const tail = [];
  let tailLength = 0;
  for (let i = words.length - 1; i >= 0; i -= 1) {
    const word = words[i];
    const extra = tailLength === 0 ? word.length : word.length + 1;
    if (tailLength + extra > tailBudget) {
      break;
    }
    tail.unshift(word);
    tailLength += extra;
  }

  if (
    head.length === 0 ||
    tail.length === 0 ||
    head.length + tail.length > words.length
  ) {
    return words.join('-').slice(0, MAX_NAME_LENGTH).replace(/-+$/g, '');
  }

  return `${head.join('-')}${LONG_NAME_MARKER}${tail.join('-')}`;
}

/**
 * Return a free folder name: base when free, else base-2, base-3, ...
 * @param {string} base - Desired folder name
 * @param {Function} isTaken - Predicate reporting whether a name is taken
 * @returns {string}
 */
function promptFolderName(base, isTaken) {
  let name = base;
  let n = 2;
  while (isTaken(name)) {
    name = `${base}-${n}`;
    n += 1;
  }
  return name;
}

/**
 * The prompt recorded as Markdown inside the task folder.
 * @param {string} request - Task text
 * @returns {string}
 */
function promptMarkdown(request) {
  return `# ${request}\n\n\`\`\`text\n${request}\n\`\`\`\n`;
}

/**
 * Endpoint URL for a target.
 * @param {string} target - Target name
 * @param {object} config - Shadow configuration
 * @returns {string|null}
 */
function targetBaseUrl(target, config) {
  if (target === 'formal-ai') {
    return config.formalAiBaseUrl;
  }
  if (target === 'qwen') {
    return config.qwenBaseUrl;
  }
  return null;
}

/**
 * POST one chat completion to a target endpoint, bounded and sanitized.
 * @param {string} baseUrl - Target base URL
 * @param {string} request - Task text
 * @param {object} [options] - Options
 * @param {number} [options.timeoutMs] - Request time limit
 * @returns {Promise<object>} Receipt {ok, status, body, error}
 */
async function postChatCompletion(baseUrl, request, options = {}) {
  const { timeoutMs = 30000 } = options;
  const url = `${baseUrl.replace(/\/+$/, '')}${DEFAULT_CHAT_PATH}`;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const response = await fetch(url, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        model: DEFAULT_MODEL,
        messages: [{ role: 'user', content: request }],
      }),
      signal: controller.signal,
    });
    const body = await response.text();
    return { ok: response.ok, status: response.status, body, error: null };
  } catch (error) {
    return { ok: false, status: null, body: '', error: error.message };
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Resolve the per-task folder for a request. The same prompt reuses its folder
 * (logs accumulate); a different task that maps to the same slug gets the next
 * free numbered name.
 * @param {string} logDir - Collection folder
 * @param {string} request - Task text
 * @returns {{dir: string, name: string, reused: boolean}}
 */
function resolveTaskDir(logDir, request) {
  const base = slugifyRequest(request);
  const markdown = promptMarkdown(request);
  let name = base;
  let n = 2;
  for (;;) {
    const dir = path.join(logDir, name);
    const promptFile = path.join(dir, 'prompt.md');
    if (!fs.existsSync(promptFile)) {
      return { dir, name, reused: false };
    }
    if (fs.readFileSync(promptFile, 'utf8') === markdown) {
      return { dir, name, reused: true };
    }
    name = `${base}-${n}`;
    n += 1;
  }
}

/**
 * Run shadow mode for one task across the configured targets.
 * @param {object} options
 * @param {string} options.request - Task text
 * @param {object} options.config - Shadow configuration (loadShadowConfig())
 * @param {string} [options.cwd] - Working directory
 * @param {Function} [options.note] - Progress note sink (stderr)
 * @returns {Promise<object>} Summary {logDir, taskDir, taskName, reused, results}
 */
async function runShadowMode(options) {
  const { request, config, cwd = process.cwd(), note = () => {} } = options;
  const logDir = resolveLogDir(config, cwd);
  fs.mkdirSync(logDir, { recursive: true });
  const {
    dir: taskDir,
    name: taskName,
    reused,
  } = resolveTaskDir(logDir, request);
  fs.mkdirSync(taskDir, { recursive: true });
  const promptFile = path.join(taskDir, 'prompt.md');
  if (!reused) {
    fs.writeFileSync(promptFile, promptMarkdown(request));
  }
  const startedAt = timestamp();
  const stamp = fileStamp();
  const results = [];

  for (const target of config.targets) {
    const baseUrl = targetBaseUrl(target, config);
    const targetDir = path.join(taskDir, target);
    fs.mkdirSync(targetDir, { recursive: true });
    const logPath = path.join(targetDir, `${stamp}.log`);
    const lines = [
      '=== Start Command Shadow Log ===',
      `Timestamp: ${startedAt}`,
      `Task: ${taskName}`,
      `Target: ${target}`,
      `Request: ${request}`,
      `Endpoint: ${baseUrl || '(not configured)'}`,
      '='.repeat(50),
      '',
    ];

    let receipt = {
      ok: false,
      status: null,
      body: '',
      error: 'endpoint not configured',
    };
    if (baseUrl) {
      note(`[shadow] ${target}: ${baseUrl}`);
      receipt = await postChatCompletion(baseUrl, request, options);
    }

    lines.push(
      receipt.error ? `Error: ${receipt.error}` : `Status: ${receipt.status}`
    );
    if (receipt.body) {
      lines.push('', receipt.body);
    }
    lines.push('', '='.repeat(50), `Finished: ${timestamp()}`);
    fs.writeFileSync(logPath, `${lines.join('\n')}\n`);
    results.push({
      target,
      ok: receipt.ok,
      logPath,
      status: receipt.status,
      error: receipt.error,
    });
  }

  return { logDir, taskDir, taskName, reused, results };
}

module.exports = {
  DEFAULT_CHAT_PATH,
  MAX_NAME_LENGTH,
  LONG_NAME_MARKER,
  promptFolderName,
  promptMarkdown,
  resolveLogDir,
  resolveTaskDir,
  runShadowMode,
  slugifyRequest,
  targetBaseUrl,
};
