/**
 * Natural-language-mode execution for start-command (issue #284).
 *
 * Natural language mode is the multi-agent form of `$`: a task is passed to the
 * configured targets (formal-ai and/or qwen), saving one log per target into a
 * per-task folder named from the task itself. A single collection folder holds
 * one folder per task; each holds the prompt as Markdown and a log subfolder per
 * target, so usage data accumulates in a tidy structure that can be turned into
 * a pull request. Each target is called through its OpenAI-compatible chat
 * completions endpoint when one is configured; when no endpoint is available the
 * task is still recorded so usage data accumulates.
 */

const fs = require('fs');
const path = require('path');
const { randomUUID } = require('crypto');

const { DEFAULT_TIMEOUT_MS } = require('./natural-language-config');

const { AbortController, setTimeout, clearTimeout } = globalThis;

const DEFAULT_CHAT_PATH = '/chat/completions';
const MAX_RESPONSE_BYTES = 16 * 1024 * 1024;
const SLUG_BYTE_LIMIT = 255;
const TRUNCATION_MARKER = '-_-';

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
 * Resolve the single collection folder natural-language logs are written to.
 * @param {object} config - Natural-language configuration
 * @param {string} cwd - Working directory
 * @returns {string}
 */
function resolveLogDir(config, cwd) {
  if (config.prDir && (!config.logDir || !path.isAbsolute(config.logDir))) {
    return config.logDir
      ? path.join(config.prDir, config.logDir)
      : config.prDir;
  }
  return config.logDir || path.join(cwd, '.start-nl');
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
  for (let keep = Math.floor(words.length / 2); keep > 0; keep -= 1) {
    const candidate = `${words.slice(0, keep).join('-')}${TRUNCATION_MARKER}${words.slice(words.length - keep).join('-')}`;
    if (Buffer.byteLength(candidate, 'utf8') <= SLUG_BYTE_LIMIT) {
      return candidate;
    }
  }
  const limit = SLUG_BYTE_LIMIT - TRUNCATION_MARKER.length;
  return Buffer.from(slug, 'utf8').subarray(0, limit).toString('utf8');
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
 * @param {object} config - Natural-language configuration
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
 * Display text for a target response: the chat message content when the body
 * is an OpenAI-shaped JSON reply, otherwise the raw body text.
 * @param {string} body - Raw response body
 * @returns {string}
 */
function responseText(body) {
  if (!body) {
    return '';
  }
  try {
    const parsed = JSON.parse(body);
    const content = parsed?.choices?.[0]?.message?.content;
    if (typeof content === 'string') {
      return content.trim();
    }
  } catch {
    // Not JSON; the endpoint returned plain text.
  }
  return body.trim();
}

/**
 * POST one chat completion to a target endpoint with a time and size limit.
 * @param {string} baseUrl - Target base URL
 * @param {string} target - Target model
 * @param {string} request - Task text
 * @param {object} [options] - Options
 * @param {number} [options.timeoutMs] - Request time limit
 * @returns {Promise<object>} Receipt {ok, status, body, error}
 */
async function postChatCompletion(baseUrl, target, request, options = {}) {
  const { timeoutMs = DEFAULT_TIMEOUT_MS } = options;
  const url = `${baseUrl.replace(/\/+$/, '')}${DEFAULT_CHAT_PATH}`;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const response = await fetch(url, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        model: target,
        messages: [{ role: 'user', content: request }],
      }),
      signal: controller.signal,
    });
    const chunks = [];
    let bytes = 0;
    if (response.body) {
      for await (const chunk of response.body) {
        bytes += chunk.length;
        if (bytes > MAX_RESPONSE_BYTES) {
          controller.abort();
          throw new Error('response too large');
        }
        chunks.push(chunk);
      }
    }
    const body = new globalThis.TextDecoder().decode(Buffer.concat(chunks));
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
    try {
      const prompt = fs.lstatSync(promptFile, { throwIfNoEntry: false });
      if (!prompt) {
        return { dir, name, reused: false };
      }
      if (prompt.isFile() && fs.readFileSync(promptFile, 'utf8') === markdown) {
        return { dir, name, reused: true };
      }
    } catch (error) {
      if (error.code === 'ENOENT') {
        return { dir, name, reused: false };
      }
      if (error.code !== 'ENOTDIR') {
        throw error;
      }
      // Only a collision at this candidate can be resolved with a suffix.
      fs.lstatSync(dir);
    }
    name = `${base}-${n}`;
    n += 1;
  }
}

function publishNewFile(destination, text) {
  const temporary = path.join(
    path.dirname(destination),
    `.${randomUUID()}.tmp`
  );
  const fd = fs.openSync(temporary, 'wx');
  try {
    try {
      fs.writeFileSync(fd, text);
    } finally {
      fs.closeSync(fd);
    }
    fs.linkSync(temporary, destination);
  } finally {
    fs.unlinkSync(temporary);
  }
}

// Publish a complete prompt without replacing another process's claim.
function claimTaskDir(logDir, request) {
  for (;;) {
    const task = resolveTaskDir(logDir, request);
    if (task.reused) {
      return task;
    }
    fs.mkdirSync(task.dir, { recursive: true });
    try {
      publishNewFile(path.join(task.dir, 'prompt.md'), promptMarkdown(request));
      return task;
    } catch (error) {
      if (error.code !== 'EEXIST') {
        throw error;
      }
    }
  }
}

/**
 * Run natural-language mode for one task across the configured targets.
 * Sequential (the default) runs Formal AI first, then Qwen double-checks the
 * same task; parallel runs both at once when configured.
 * @param {object} options
 * @param {string} options.request - Task text
 * @param {object} options.config - Natural-language configuration (loadNaturalLanguageConfig())
 * @param {string} [options.cwd] - Working directory
 * @param {Promise<void>} [options.waitForCommand] - Signals command completion
 * @param {Function} [options.note] - Progress note sink (stderr)
 * @returns {Promise<object>} Summary {logDir, taskDir, taskName, reused, results}
 */
async function runNaturalLanguageMode(options) {
  const {
    request,
    config,
    cwd = process.cwd(),
    waitForCommand,
    note = () => {},
  } = options;
  const startedAt = timestamp();
  const stamp = `${fileStamp()}-${randomUUID()}`;

  const callTarget = async (target) => {
    const baseUrl = targetBaseUrl(target, config);
    note(`[natural-language] ${target}: ${baseUrl || '(not configured)'}`);
    if (!baseUrl) {
      return { target, baseUrl, ok: false, error: 'endpoint not configured' };
    }
    const receipt = await postChatCompletion(baseUrl, target, request, {
      timeoutMs: config.timeoutMs,
    });
    return { target, baseUrl, ...receipt };
  };

  let settled;
  if (config.executionMode === 'parallel') {
    settled = await Promise.allSettled(config.targets.map(callTarget));
  } else {
    // Sequential is the default: each target answers in order (Formal AI first,
    // then Qwen double-checks), so the operational order always holds.
    settled = [];
    for (const target of config.targets) {
      try {
        settled.push({ status: 'fulfilled', value: await callTarget(target) });
      } catch (reason) {
        settled.push({ status: 'rejected', reason });
      }
    }
  }

  // Keep the command's workspace free of natural-language writes until it finishes.
  await waitForCommand;
  const logDir = resolveLogDir(config, cwd);
  fs.mkdirSync(logDir, { recursive: true });
  const {
    dir: taskDir,
    name: taskName,
    reused,
  } = claimTaskDir(logDir, request);
  const results = [];
  for (const result of settled) {
    if (result.status === 'rejected') {
      note(
        `[natural-language] could not get target receipt: ${result.reason.message}`
      );
      continue;
    }
    const receipt = result.value;
    const { target, baseUrl } = receipt;
    try {
      const targetDir = path.join(taskDir, target);
      fs.mkdirSync(targetDir, { recursive: true });
      const logPath = path.join(targetDir, `${stamp}.log`);
      const lines = [
        '=== Start Command Natural Language Log ===',
        `Timestamp: ${startedAt}`,
        `Task: ${taskName}`,
        `Target: ${target}`,
        `Request: ${request}`,
        `Endpoint: ${baseUrl || '(not configured)'}`,
        '='.repeat(50),
        '',
      ];

      lines.push(
        receipt.error ? `Error: ${receipt.error}` : `Status: ${receipt.status}`
      );
      if (receipt.body) {
        lines.push('', receipt.body);
      }
      lines.push('', '='.repeat(50), `Finished: ${timestamp()}`);
      publishNewFile(logPath, `${lines.join('\n')}\n`);
      results.push({
        target,
        ok: receipt.ok,
        logPath,
        status: receipt.status ?? null,
        error: receipt.error,
        text: responseText(receipt.body),
      });
    } catch (error) {
      note(`[natural-language] could not write target log: ${error.message}`);
    }
  }

  return { logDir, taskDir, taskName, reused, results };
}

module.exports = {
  DEFAULT_CHAT_PATH,
  SLUG_BYTE_LIMIT,
  TRUNCATION_MARKER,
  promptFolderName,
  promptMarkdown,
  resolveLogDir,
  resolveTaskDir,
  responseText,
  runNaturalLanguageMode,
  slugifyRequest,
  targetBaseUrl,
};
