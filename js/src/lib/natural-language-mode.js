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
 *
 * Execution: configured agent targets receive the task with the agentic tool
 * set advertised, so their agentic path plans tool calls instead of only
 * answering. Each planned call is executed here in the working directory
 * (shell command, file read, file write), the result is fed back as a tool
 * message, and the loop continues until the target stops planning — so `$ <task>`
 * does the work, not just describes it. Agent targets are opt-in (the
 * `agentTargets` config key or START_NL_AGENT_TARGETS) because the shared
 * golden contract pins the plain question-answering request shape. Every round
 * and every executed call is logged byte-exact for the record.
 */

const fs = require('fs');
const path = require('path');
const { randomUUID } = require('crypto');
const { spawnSync } = require('child_process');

const {
  DEFAULT_TIMEOUT_MS,
  DEFAULT_AGENT_TARGETS,
  DEFAULT_AGENT_TIME_BUDGET_MS,
} = require('./natural-language-config');

const { AbortController, setTimeout, clearTimeout } = globalThis;

const DEFAULT_CHAT_PATH = '/chat/completions';
const MAX_RESPONSE_BYTES = 16 * 1024 * 1024;
const SLUG_BYTE_LIMIT = 255;
const TRUNCATION_MARKER = '-_-';

// Agentic execution bounds. The plan-execute-feed loop is bounded only by the
// per-agent wall-clock budget (DEFAULT_AGENT_TIME_BUDGET_MS, 24h by default):
// a confused planner cannot spin forever, but a long multi-step task is never
// cut off by an arbitrary round count. The command timeout and output cap keep
// each executed step bounded and the logs readable.
const DEFAULT_COMMAND_TIMEOUT_MS = 60000;
const MAX_TOOL_OUTPUT_BYTES = 256 * 1024;

/**
 * The tool set advertised to agent targets. The names match Formal AI's
 * agentic capability table (read_file, write_file, shell aliases), so its
 * planner grounds them and emits executable tool calls.
 */
const AGENT_TOOLS = Object.freeze([
  {
    type: 'function',
    function: {
      name: 'read_file',
      description:
        'Read a file from the working directory and return its content.',
      parameters: {
        type: 'object',
        properties: { path: { type: 'string', description: 'File path.' } },
        required: ['path'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'write_file',
      description:
        'Write content to a file in the working directory, creating parent directories.',
      parameters: {
        type: 'object',
        properties: {
          path: { type: 'string', description: 'File path.' },
          content: { type: 'string', description: 'Full file content.' },
        },
        required: ['path', 'content'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'run_shell_command',
      description:
        'Run a shell command in the working directory and return its stdout, stderr and exit code.',
      parameters: {
        type: 'object',
        properties: {
          command: { type: 'string', description: 'The shell command.' },
        },
        required: ['command'],
      },
    },
  },
]);

// Tool-name aliases from Formal AI's agentic capability table, so a planner
// that renames a tool still lands on the right local executor.
const SHELL_TOOL_NAMES = new Set([
  'run_shell_command',
  'shell',
  'bash',
  'exec_command',
  'run_command',
  'run_terminal_command',
  'computer_use',
  'code_interpreter',
]);
const READ_TOOL_NAMES = new Set([
  'read_file',
  'read',
  'view_file',
  'open_file',
  'openFile',
  'read_local_file',
  'file_read',
]);
const WRITE_TOOL_NAMES = new Set(['write_file', 'write', 'create_file']);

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
 * The continuation nudge sent after a tool round to keep the target planning
 * instead of answering from the first settled result. Each target class needs a
 * different nudge:
 *
 * * formal-ai's planner matches its seeded `agentic_continuation` cue as a
 *   whole message and restores the exact task from the dialog history, then
 *   re-plans the remaining work. Any extra phrasing breaks the whole-message
 *   match, so the planner reads the nudge as a new request and extracts a stray
 *   command from the prose (issue: stray bare `git` after a successful
 *   `git log`). It therefore gets the bare seeded cue.
 * * Other targets (qwen and any future LLM planner) have no internal task
 *   restoration: a bare cue is ambiguous to them ("continue what?"), so they
 *   drift into unrelated exploration and keep planning. They get the task
 *   restated so the work to continue is unambiguous.
 *
 * @param {string} target - Target name
 * @param {string} request - Task text
 * @returns {string}
 */
function continuationNudge(target, request) {
  if (target === 'formal-ai') {
    return 'please continue';
  }
  return (
    `The task is not complete yet. The task is: "${request}". ` +
    'Continue executing it with the tools until every part of the task ' +
    'has actually been done. When the whole task is finished, give the ' +
    'final answer.'
  );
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
 * @param {Array<object>} messages - Conversation messages
 * @param {object} [options] - Options
 * @param {number} [options.timeoutMs] - Request time limit
 * @param {Array<object>} [options.tools] - Advertised tool set (agentic mode)
 * @param {string} [options.toolChoice] - Tool choice ('auto' enables planning)
 * @returns {Promise<object>} Receipt {ok, status, body, error}
 */
async function postChatMessages(baseUrl, target, messages, options = {}) {
  const { timeoutMs = DEFAULT_TIMEOUT_MS, tools, toolChoice } = options;
  const url = `${baseUrl.replace(/\/+$/, '')}${DEFAULT_CHAT_PATH}`;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const payload = { model: target, messages };
    if (Array.isArray(tools) && tools.length > 0) {
      payload.tools = tools;
      payload.tool_choice = toolChoice || 'auto';
    }
    const response = await fetch(url, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(payload),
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
 * POST one single-turn chat completion to a target endpoint.
 * @param {string} baseUrl - Target base URL
 * @param {string} target - Target model
 * @param {string} request - Task text
 * @param {object} [options] - Options (see postChatMessages)
 * @returns {Promise<object>} Receipt {ok, status, body, error}
 */
function postChatCompletion(baseUrl, target, request, options = {}) {
  return postChatMessages(
    baseUrl,
    target,
    [{ role: 'user', content: request }],
    options
  );
}

/**
 * Parse a tool call's JSON arguments, tolerating malformed input.
 * @param {object} call - A chat-completions tool call
 * @returns {object} Parsed arguments, or an empty object
 */
function parseToolCallArguments(call) {
  try {
    const parsed = JSON.parse(call?.function?.arguments ?? '{}');
    return parsed !== null &&
      typeof parsed === 'object' &&
      !Array.isArray(parsed)
      ? parsed
      : {};
  } catch {
    return {};
  }
}

/**
 * Clamp tool output to the log-friendly byte cap, marking the cut.
 * @param {string} text - Raw output
 * @returns {string} Clamped output
 */
function clampToolOutput(text) {
  const buffer = Buffer.from(String(text ?? ''), 'utf8');
  if (buffer.length <= MAX_TOOL_OUTPUT_BYTES) {
    return buffer.toString('utf8');
  }
  const head = buffer.subarray(0, MAX_TOOL_OUTPUT_BYTES).toString('utf8');
  return `${head}\n[truncated at ${MAX_TOOL_OUTPUT_BYTES} bytes]`;
}

/**
 * Execute one planned tool call locally in the working directory. The result
 * text is fed back to the target as the tool message: shell results carry a
 * JSON receipt (exit_code/stdout/stderr) that Formal AI's planner parses,
 * file results are the file content or a JSON error receipt.
 * @param {object} call - A chat-completions tool call
 * @param {string} cwd - Working directory the call runs in
 * @param {number} [commandTimeoutMs] - Per-command time limit
 * @returns {{ok: boolean, output: string}}
 */
function executeToolCall(
  call,
  cwd,
  commandTimeoutMs = DEFAULT_COMMAND_TIMEOUT_MS
) {
  const name = String(call?.function?.name ?? '');
  const args = parseToolCallArguments(call);
  if (SHELL_TOOL_NAMES.has(name.toLowerCase())) {
    const command = typeof args.command === 'string' ? args.command : '';
    if (!command.trim()) {
      return {
        ok: false,
        output: JSON.stringify({
          exit_code: null,
          stdout: '',
          stderr: 'empty command',
          error: 'empty command',
        }),
      };
    }
    let result;
    try {
      // Natural-language mode exists to run the shell command the agent planned
      // from the user's own request; executing it is the feature's explicit
      // purpose, so the shell is intentional, not an injection vulnerability.
      // The command is never interpolated into a larger script — it is the whole
      // argv passed to a fixed `/bin/sh -c`, bounded by a timeout and a cwd.
      // codeql[js/command-line-injection]
      result = spawnSync('/bin/sh', ['-c', command], {
        cwd,
        timeout: commandTimeoutMs,
        maxBuffer: MAX_TOOL_OUTPUT_BYTES * 2,
        encoding: 'utf8',
      });
    } catch (error) {
      return {
        ok: false,
        output: JSON.stringify({
          exit_code: null,
          stdout: '',
          stderr: error.message,
          error: error.message,
        }),
      };
    }
    const timedOut =
      result.signal === 'SIGTERM' && result.error?.code === 'ETIMEDOUT';
    const exitCode = typeof result.status === 'number' ? result.status : null;
    const receipt = {
      exit_code: exitCode,
      stdout: clampToolOutput(result.stdout ?? ''),
    };
    // stderr is only reported on failure: Formal AI's result parser treats a
    // non-empty stderr field as an error signal even when the exit code is 0,
    // so successful commands must not carry it (the log keeps the command).
    if (exitCode !== 0 || timedOut) {
      receipt.stderr = clampToolOutput(result.stderr ?? '');
    }
    if (timedOut) {
      receipt.timed_out = true;
      receipt.error = `command timed out after ${commandTimeoutMs}ms`;
    }
    return { ok: !timedOut && exitCode === 0, output: JSON.stringify(receipt) };
  }
  if (READ_TOOL_NAMES.has(name.toLowerCase())) {
    const rawPath =
      typeof args.path === 'string' && args.path.trim()
        ? args.path.trim()
        : typeof args.filePath === 'string'
          ? args.filePath.trim()
          : typeof args.file_path === 'string'
            ? args.file_path.trim()
            : '';
    const target = rawPath ? path.resolve(cwd, rawPath) : '';
    if (!target) {
      return {
        ok: false,
        output: JSON.stringify({ error: 'missing path' }),
        sourceRead: {
          path: rawPath,
          success: false,
          complete: false,
          format: 'raw',
          error: 'missing path',
        },
      };
    }
    try {
      // A structured success receipt plus the source_read metadata formal-ai's
      // progress tracker binds to the read call (path must match the call's
      // argument), so the planner verifies the readback as a success.
      const content = clampToolOutput(fs.readFileSync(target, 'utf8'));
      return {
        ok: true,
        output: JSON.stringify({
          path: rawPath,
          success: true,
          complete: true,
          format: 'raw',
          exit_code: 0,
          content,
        }),
        sourceRead: {
          path: rawPath,
          success: true,
          complete: true,
          format: 'raw',
        },
      };
    } catch (error) {
      return {
        ok: false,
        output: JSON.stringify({ error: error.message, path: rawPath }),
        sourceRead: {
          path: rawPath,
          success: false,
          complete: false,
          format: 'raw',
          error_code: error.code === 'ENOENT' ? 'ENOENT' : null,
          error: error.message,
        },
      };
    }
  }
  if (WRITE_TOOL_NAMES.has(name.toLowerCase())) {
    const target =
      typeof args.path === 'string' && args.path.trim()
        ? path.resolve(cwd, args.path.trim())
        : '';
    if (!target) {
      return { ok: false, output: JSON.stringify({ error: 'missing path' }) };
    }
    const content = typeof args.content === 'string' ? args.content : '';
    try {
      fs.mkdirSync(path.dirname(target), { recursive: true });
      fs.writeFileSync(target, content, 'utf8');
      return {
        ok: true,
        output: JSON.stringify({
          ok: true,
          path: args.path,
          bytes: Buffer.byteLength(content, 'utf8'),
          exit_code: 0,
        }),
      };
    } catch (error) {
      return {
        ok: false,
        output: JSON.stringify({ error: error.message, path: args.path }),
      };
    }
  }
  return {
    ok: false,
    output: JSON.stringify({ error: `unsupported tool: ${name}` }),
  };
}

/**
 * Extract the assistant message from a chat-completions response body.
 * @param {string} body - Raw response body
 * @returns {object|null} The first choice's message, or null
 */
function assistantMessageOf(body) {
  try {
    const parsed = JSON.parse(body);
    const message = parsed?.choices?.[0]?.message;
    return message !== null && typeof message === 'object' ? message : null;
  } catch {
    return null;
  }
}

/**
 * Run the agentic loop for one agent target: post the task with the tool set
 * advertised, execute every planned tool call locally, feed the results back,
 * and continue until the target stops planning (or the per-agent wall-clock
 * budget elapses). There is no round cap: the loop runs as long as the target
 * keeps planning and the time budget remains. Every round is recorded so the
 * log keeps the byte-exact transcript.
 * @param {string} baseUrl - Target base URL
 * @param {string} target - Target model
 * @param {string} request - Task text
 * @param {object} [options] - Options
 * @param {number} [options.timeoutMs] - Per-request time limit
 * @param {number} [options.commandTimeoutMs] - Per-command time limit
 * @param {number} [options.timeBudgetMs] - Per-agent wall-clock budget for the loop
 * @param {string} [options.cwd] - Working directory tool calls run in
 * @param {Function} [options.note] - Progress note sink
 * @returns {Promise<object>} {receipt, rounds, executed}
 */
async function runAgentTarget(baseUrl, target, request, options = {}) {
  const {
    timeoutMs = DEFAULT_TIMEOUT_MS,
    commandTimeoutMs = DEFAULT_COMMAND_TIMEOUT_MS,
    timeBudgetMs = DEFAULT_AGENT_TIME_BUDGET_MS,
    cwd = process.cwd(),
    note = () => {},
  } = options;
  const messages = [{ role: 'user', content: request }];
  const rounds = [];
  const executed = [];
  // The loop always runs at least once and assigns receipt before it is read,
  // so no initializer is needed.
  let receipt;
  const startedAt = Date.now();
  let roundNumber = 0;
  for (;;) {
    roundNumber += 1;
    receipt = await postChatMessages(baseUrl, target, messages, {
      timeoutMs,
      tools: AGENT_TOOLS,
      toolChoice: 'auto',
    });
    const message = receipt.ok ? assistantMessageOf(receipt.body) : null;
    const calls = Array.isArray(message?.tool_calls) ? message.tool_calls : [];
    const round = {
      round: roundNumber,
      request: { messages: messages.map((entry) => ({ ...entry })) },
      receipt,
      toolCalls: calls.map((call) => ({
        id: call?.id ?? null,
        name: call?.function?.name ?? null,
        arguments: call?.function?.arguments ?? null,
      })),
      toolResults: [],
    };
    rounds.push(round);
    if (!receipt.ok || calls.length === 0) {
      break;
    }
    messages.push({
      role: 'assistant',
      content: typeof message.content === 'string' ? message.content : '',
      tool_calls: calls,
    });
    for (const call of calls) {
      const name = call?.function?.name ?? 'unknown';
      note(
        `[natural-language] ${target} executes ${name}: ${String(call?.function?.arguments ?? '').slice(0, 200)}`
      );
      const result = executeToolCall(call, cwd, commandTimeoutMs);
      executed.push({
        round: roundNumber,
        name,
        arguments: call?.function?.arguments ?? null,
        ok: result.ok,
      });
      round.toolResults.push({
        tool_call_id: call?.id ?? null,
        name,
        ok: result.ok,
        output: result.output,
      });
      const toolMessage = {
        role: 'tool',
        tool_call_id: call?.id ?? null,
        name,
        content: result.output,
      };
      // Read results carry the source_read metadata formal-ai's progress
      // tracker binds to the read call; failures are flagged is_error.
      if (result.sourceRead) {
        toolMessage.source_read = result.sourceRead;
        if (!result.ok) {
          toolMessage.is_error = true;
        }
      }
      messages.push(toolMessage);
    }
    // The planner settles on the first settled tool result and answers from it
    // even when the task has several steps (it runs `pwd`/`ls`, then reports
    // that instead of doing the work). Keep it planning until the whole task is
    // actually done, but only while the per-agent wall-clock budget remains.
    // continuationNudge picks the phrasing each target class understands:
    // formal-ai's seeded continuation cue (which restores the exact task from
    // history) versus a restated task for LLM planners that have no internal
    // task restoration and would read a bare cue as ambiguous.
    if (Date.now() - startedAt >= timeBudgetMs) {
      break;
    }
    messages.push({
      role: 'user',
      content: continuationNudge(target, request),
    });
  }
  return { receipt, rounds, executed };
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
 * Render the byte-exact agentic transcript for a target log: every round's
 * request, response, planned tool calls and executed results.
 * @param {object} agent - {rounds, executed} from runAgentTarget
 * @returns {string[]} Log lines
 */
function renderAgentTranscript(agent) {
  const lines = ['', '=== Agentic execution transcript ==='];
  for (const round of agent.rounds ?? []) {
    lines.push('', `--- Round ${round.round} ---`);
    lines.push('Request messages:');
    for (const message of round.request.messages) {
      if (message.role === 'tool') {
        lines.push(
          `  [tool ${message.name} -> ${message.tool_call_id}] ${message.content}`
        );
      } else if (Array.isArray(message.tool_calls)) {
        lines.push(`  [${message.role}] ${message.content}`);
        for (const call of message.tool_calls) {
          lines.push(
            `    tool_call ${call.function.name}(${call.function.arguments})`
          );
        }
      } else {
        lines.push(`  [${message.role}] ${message.content}`);
      }
    }
    lines.push(
      `Response status: ${round.receipt.ok ? round.receipt.status : 'error'}`
    );
    if (round.receipt.error) {
      lines.push(`Response error: ${round.receipt.error}`);
    }
    if (round.receipt.body) {
      lines.push('Response body:');
      lines.push(round.receipt.body);
    }
    for (const result of round.toolResults) {
      lines.push(
        `Executed ${result.name} (id ${result.tool_call_id}) ok=${result.ok}:`
      );
      lines.push(result.output);
    }
  }
  lines.push('', `Executed tool calls: ${(agent.executed ?? []).length}`);
  for (const entry of agent.executed ?? []) {
    lines.push(
      `  round ${entry.round}: ${entry.name} ok=${entry.ok} args=${entry.arguments}`
    );
  }
  return lines;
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
 * @returns {Promise<object>} Summary {logDir, taskDir, taskName, reused,
 *   results, failures, authority, succeeded} — `authority` is the last agent
 *   target that ran (the corrector) and `succeeded` is its verdict.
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
  const agentTargets = Array.isArray(config.agentTargets)
    ? config.agentTargets
    : DEFAULT_AGENT_TARGETS;

  const callTarget = async (target) => {
    const baseUrl = targetBaseUrl(target, config);
    note(`[natural-language] ${target}: ${baseUrl || '(not configured)'}`);
    if (!baseUrl) {
      return { target, baseUrl, ok: false, error: 'endpoint not configured' };
    }
    if (agentTargets.includes(target)) {
      // Agent targets execute: the task is posted with the agentic tool set,
      // planned tool calls run here, and results are fed back until the target
      // stops planning. The loop transcript is logged with the receipt.
      const agent = await runAgentTarget(baseUrl, target, request, {
        timeoutMs: config.timeoutMs,
        timeBudgetMs: config.agentTimeBudgetMs,
        cwd,
        note,
      });
      return { target, baseUrl, ...agent.receipt, agent };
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
  let failures = 0;
  for (const result of settled) {
    if (result.status === 'rejected') {
      failures += 1;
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
      if (receipt.agent) {
        lines.push(...renderAgentTranscript(receipt.agent));
      }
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
        ranAsAgent: Boolean(receipt.agent),
        executed: receipt.agent?.executed ?? [],
      });
    } catch (error) {
      note(`[natural-language] could not write target log: ${error.message}`);
    }
  }

  // Corrector semantics: targets run in configured order (Formal AI first,
  // then Qwen), and the last target that ran as an agent is the final
  // authority — it sees the workspace the earlier targets left and corrects or
  // completes the work. The command succeeds when the final authority
  // succeeded: its receipt is ok and every tool call it executed succeeded.
  // Earlier targets' failures are logged receipts — the dataset backlog — not
  // command failures, because the corrector exists precisely for them. When
  // no agent target ran (endpoints unconfigured, or plain targets only), the
  // established contract holds: target-level errors are logged receipts, and
  // only rejected targets or failed tool calls fail the command.
  const authority = [...results].reverse().find((result) => result.ranAsAgent);
  const executed = results.flatMap((result) => result.executed ?? []);
  const succeeded = authority
    ? authority.ok && (authority.executed ?? []).every((entry) => entry.ok)
    : failures === 0 && executed.every((entry) => entry.ok);

  return {
    logDir,
    taskDir,
    taskName,
    reused,
    results,
    failures,
    authority: authority?.target ?? null,
    succeeded,
  };
}

module.exports = {
  AGENT_TOOLS,
  DEFAULT_CHAT_PATH,
  DEFAULT_AGENT_TIME_BUDGET_MS,
  SLUG_BYTE_LIMIT,
  TRUNCATION_MARKER,
  executeToolCall,
  parseToolCallArguments,
  postChatMessages,
  promptFolderName,
  promptMarkdown,
  renderAgentTranscript,
  resolveLogDir,
  resolveTaskDir,
  responseText,
  runAgentTarget,
  runNaturalLanguageMode,
  slugifyRequest,
  targetBaseUrl,
};
