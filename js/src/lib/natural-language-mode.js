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
 * The mode is the single source of console rendering: it streams every
 * session, the summary block (verdict, calls, logged targets, final
 * authority) and the final authority answer itself, and the CLI never
 * re-prints what the mode already streamed.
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
// The host shell dialect (posix vs powershell) comes from the shared
// shell utilities so the natural-language executor and start-command
// agree on which shell runs planned commands.
const { defaultShellQuotingStyle } = require('./shell-utils');

const {
  DEFAULT_TIMEOUT_MS,
  DEFAULT_AGENT_TARGETS,
  DEFAULT_AGENT_TIME_BUDGET_MS,
  SLUG_BYTE_LIMIT,
  TRUNCATION_MARKER,
  slugifyRequest,
  slugTruncated,
  targetEnvFor,
} = require('./natural-language-config');
// Rendering helpers (single-layer timeline console narration + byte-exact log
// transcript) live in the sibling module so this client stays within the line
// budget.
const {
  agentVerdict,
  createRenderers,
  renderAgentTranscript,
  sessionHeaderLines,
  spineGuardedNote,
} = require('./natural-language-console');
// Chat-completions request helpers live in the sibling module so this client
// stays within the line budget; trace handoff helpers likewise.
const {
  postChatCompletion,
  postChatMessages,
} = require('./natural-language-chat');
const {
  handoffMessage,
  reasoningTextOf,
  THINKING_FIELDS,
} = require('./natural-language-trace');
// Task-folder storage (prompt/log layout and publish-once claims) lives in the
// sibling module so this client stays within the line budget.
const {
  agentLog,
  claimTaskDir,
  fileStamp,
  publishNewFile,
  promptFolderName,
  promptMarkdown,
  resolveLogDir,
  resolveTaskDir,
  timestamp,
} = require('./natural-language-store');

// Agentic execution bounds. The plan-execute-feed loop is bounded only by the
// per-agent wall-clock budget (DEFAULT_AGENT_TIME_BUDGET_MS, 24h by default);
// a confused planner cannot spin forever. The command timeout and output cap
// keep each executed step bounded and the logs readable.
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
    // Windows CI has no /bin/sh (windows-2025), so the shell is resolved per
    // platform from the shared quoting-style helper: `/bin/sh -c` on posix
    // hosts, the powershell dialect on win32. Natural-language mode exists to
    // run the shell command the agent planned from the user's own request, so
    // the shell is intentional: the command is never interpolated into a
    // larger script — it is the whole argv passed to a fixed shell binary,
    // bounded by a timeout and a cwd, so the receipt carries the real
    // exit_code and stdout on every platform.
    // codeql[js/command-line-injection]
    const isPowerShell = defaultShellQuotingStyle() === 'powershell';
    let result;
    try {
      result = spawnSync(
        isPowerShell ? 'powershell' : '/bin/sh',
        isPowerShell
          ? ['-NoProfile', '-NonInteractive', '-Command', command]
          : ['-c', command],
        {
          cwd,
          timeout: commandTimeoutMs,
          maxBuffer: MAX_TOOL_OUTPUT_BYTES * 2,
          encoding: 'utf8',
        }
      );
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
 * @param {object} [options.renderer] - Console renderer set from config
 * @param {object|null} [options.traceMessage] - Trace of the previous agent
 *   target, placed before the user task message so the target does not recheck
 *   work already done
 * @returns {Promise<object>} {receipt, rounds, executed, settled, progress}
 */
async function runAgentTarget(baseUrl, target, request, options = {}) {
  const {
    timeoutMs = DEFAULT_TIMEOUT_MS,
    commandTimeoutMs = DEFAULT_COMMAND_TIMEOUT_MS,
    timeBudgetMs = DEFAULT_AGENT_TIME_BUDGET_MS,
    cwd = process.cwd(),
    note: rawNote = () => {},
    renderer = createRenderers({}),
    traceMessage: trace = null,
    env = null,
  } = options;
  // Spine invariant (docs/output-guidelines.md): every dollar-prefixed command
  // line is immediately preceded by a bar spine line, even across a speech
  // block, a footer, the summary block or a round-failure line.
  const note = spineGuardedNote(rawNote);
  const messages = [];
  if (trace) {
    messages.push(trace);
  }
  messages.push({ role: 'user', content: request });
  const rounds = [];
  const executed = [];
  // Per-target progress: successful and failed tool call counts plus the
  // final speech, so the verdict reflects actual work.
  let okCalls = 0;
  let failedCalls = 0;
  let finalSpeech = '';
  // The loop always runs at least once and assigns receipt before it is read.
  let receipt;
  // Settled: ok receipt with no tool calls; else unsettled.
  let settled = false;
  const startedAt = Date.now();
  let roundNumber = 0;
  for (;;) {
    roundNumber += 1;
    receipt = await postChatMessages(baseUrl, target, messages, {
      timeoutMs,
      tools: AGENT_TOOLS,
      toolChoice: 'auto',
      env,
    });
    const message = receipt.ok ? assistantMessageOf(receipt.body) : null;
    const calls = Array.isArray(message?.tool_calls) ? message.tool_calls : [];
    const round = {
      round: roundNumber,
      request: { messages: messages.map((entry) => ({ ...entry })) },
      receipt,
      // The model's thinking for this round, captured from whichever
      // OpenAI-compatible reasoning field it answers with so it is never
      // lost from the per-target log.
      reasoning: reasoningTextOf(message),
      toolCalls: calls.map((call) => ({
        id: call?.id ?? null,
        name: call?.function?.name ?? null,
        arguments: call?.function?.arguments ?? null,
      })),
      toolResults: [],
    };
    rounds.push(round);
    // A failed round receipt is narrated on the timeline before breaking: a
    // cross marker with the failure text, so it is visible in the console.
    if (!receipt.ok) {
      for (const line of renderer.roundFailure(
        roundNumber,
        receipt.error || 'no error text'
      )) {
        note(line);
      }
    }
    const speech =
      receipt.ok && message && typeof message.content === 'string'
        ? message.content
        : '';
    if (!receipt.ok || calls.length === 0) {
      settled = receipt.ok && calls.length === 0;
      finalSpeech = speech;
      // A settled round that produced neither speech nor tool calls gets the
      // explicit no-output marker inside the spine, so the emptiness is
      // visible instead of a bare verdict (new spec, part 2).
      if (settled && speech.trim() === '') {
        note(renderer.noOutput());
      }
      break;
    }
    const assistantMessage = {
      role: 'assistant',
      content: speech,
      tool_calls: calls,
    };
    // The thinking trace rides back into the conversation under whichever
    // reasoning field the target used (OpenAI-compatible endpoints such as
    // Qwen's carry `reasoning_content`), so a thinking model never loses its
    // own reasoning across rounds.
    for (const field of THINKING_FIELDS) {
      if (message[field] !== undefined) {
        assistantMessage[field] = message[field];
      }
    }
    messages.push(assistantMessage);
    // Intermediate assistant speech sits inside the spine: bar-prefixed
    // lines with empty spine lines around the group, so speech never breaks
    // the spine (new spec, part 1) — drawn as it happens (rendering only).
    for (const line of renderer.spacedSpeech(speech)) {
      note(line);
    }
    for (const call of calls) {
      const name = call?.function?.name ?? 'unknown';
      const args = call?.function?.arguments ?? null;
      const result = executeToolCall(call, cwd, commandTimeoutMs);
      // The command block breaks the spine: empty line, dollar command,
      // output, empty line, marker, spine resume (marker adjacent to the
      // spine) — drawn as one piece so no speech can wedge between the
      // marker and the spine (new spec, part 3).
      for (const line of renderer.result(name, args, result)) {
        note(line);
      }
      executed.push({
        round: roundNumber,
        name,
        arguments: args,
        ok: result.ok,
      });
      if (result.ok) {
        okCalls += 1;
      } else {
        failedCalls += 1;
      }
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
  return {
    receipt,
    rounds,
    executed,
    settled,
    progress: { okCalls, failedCalls, speech: finalSpeech },
    // System messages (the handoff trace and any seeded cue) that opened the
    // conversation, and the last round's thinking text: both are logged once
    // at the top of the per-target log so the full trace is recoverable.
    systemMessages: messages.filter((entry) => entry.role === 'system'),
    finalReasoning: reasoningTextOf(assistantMessageOf(receipt?.body)),
  };
}

/**
 * Run natural-language mode for one task across the configured targets.
 * Sequential (the default) runs Formal AI first, then Qwen double-checks the
 * same task; parallel runs both at once when configured.
 * @param {object} options
 * @param {string} options.request - Task text
 * @param {object} options.config - Natural-language configuration (loadNaturalLanguageConfig())
 * @param {string} [options.cwd] - Working directory
 * @param {boolean} [options.handoffTrace] - When true, the next target's
 *   request carries a compact trace of the previous agent target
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
    note: rawNote = () => {},
  } = options;
  const handoffTrace = options.handoffTrace ?? config.handoffTrace ?? false;
  // Renderer set selected from config: timelineStyle (single default, nested
  // alternative) and embedJson (default false). Receipts/logs unchanged.
  const renderer = createRenderers(config);
  // Spine invariant (docs/output-guidelines.md): every dollar-prefixed command
  // line is immediately preceded by a bar spine line. The guard is idempotent,
  // so the sink the agent loop draws through (passed in below) is unchanged
  // when it was already guarded.
  const note = spineGuardedNote(rawNote);
  const startedAt = timestamp();
  const stamp = `${fileStamp()}-${randomUUID()}`;
  const agentTargets = Array.isArray(config.agentTargets)
    ? config.agentTargets
    : DEFAULT_AGENT_TARGETS;
  // Compact trace of the previous agent target, handed to the NEXT target as a
  // system message before its user task message so it does not recheck the
  // work already done. Only agent-target traces are handed off; plain target
  // receipts stay as they are (no trace is built for them).
  let previousAgentTrace = null;
  const rememberAgentTrace = (receipt) => {
    if (handoffTrace && receipt.agent) {
      previousAgentTrace = handoffMessage(
        receipt.target,
        receipt.agent,
        responseText(receipt.body),
        receipt.agent.settled === true
      );
    }
  };

  // Each session streams live in configured order: the header metadata lines
  // open it, tool calls and result markers narrate as they happen, and closing
  // the session here prints the agent's speech inside the spine and the
  // verdict footer. Between one agent section and the next agent header the
  // The T-shaped handoff separator sits between bar spine lines — never
  // completely empty lines (new spec, part 4); nothing is re-rendered at the
  // end, so no line is printed twice.
  let sessionBlocks = 0;
  const separateSessions = () => {
    if (sessionBlocks > 0) {
      for (const line of renderer.handoffSeparator()) {
        note(line);
      }
    }
    sessionBlocks += 1;
  };
  const closeSession = (target, ok, detail) => {
    for (const line of renderer.footer(target, ok, detail)) {
      note(line);
    }
  };
  const openSession = (target, detail) => {
    for (const line of sessionHeaderLines(target, detail)) {
      note(line);
    }
    // The header block and the command / output / marker / footer block read
    // as separate beats: the command block breaks the spine with a completely
    // empty line outside, so no separator line is drawn after the header.
  };

  const callTarget = async (target) => {
    const baseUrl = targetBaseUrl(target, config);
    // The agent name is printed exactly once in the session header metadata
    // and once in the footer metadata. An unconfigured endpoint is rendered
    // exactly once here, as a failed session block (no header — nothing ran).
    if (!baseUrl) {
      const failure = 'endpoint not configured';
      separateSessions();
      // Rendered exactly once as a failed session block: the header metadata
      // (agent name once, error detail), then the failed footer. Nothing ran,
      // so no calls or speech sit between them.
      openSession(target, failure);
      closeSession(target, false, failure);
      return { target, baseUrl, ok: false, error: failure };
    }
    separateSessions();
    openSession(target, baseUrl);
    if (agentTargets.includes(target)) {
      // Agent targets execute: the task is posted with the agentic tool set,
      // planned tool calls run here, and results are fed back until the target
      // stops planning. The loop transcript is logged with the receipt. When
      // handoff is enabled, the previous agent's trace rides along as a system
      // message before the task.
      let agent;
      try {
        agent = await runAgentTarget(baseUrl, target, request, {
          timeoutMs: config.timeoutMs,
          timeBudgetMs: config.agentTimeBudgetMs,
          cwd,
          note,
          renderer,
          traceMessage: previousAgentTrace,
          env: targetEnvFor(target, config),
        });
      } finally {
        // The session closes with the agent's final speech as plain lines and
        // the verdict footer, even when the loop threw. Rendering must never
        // change the receipt or the run.
        try {
          const receipt = agent?.receipt;
          if (receipt?.error) {
            closeSession(target, false, `receipt error: ${receipt.error}`);
          } else {
            // The agent's final speech is always drawn between the header
            // spine and the footer marker: a settled session with no tool
            // calls still prints its speech here, so it is never dropped.
            for (const line of renderer.spacedSpeech(
              responseText(receipt?.body)
            )) {
              note(line);
            }
            const detail =
              agent?.settled === true
                ? `settled after ${agent.rounds?.length ?? 0} round(s)`
                : 'time budget elapsed without settling';
            // The verdict reflects actual work: succeeded only when at
            // least one tool call succeeded, failed when the session ran
            // only failing tool calls or settled with speech but zero tool
            // calls, and no progress when it settled with no tool calls and
            // no speech. The settled detail stays on the line.
            const verdict = agentVerdict(
              receipt?.ok === true,
              agent?.progress,
              detail
            );
            closeSession(target, verdict.verdict, verdict.detail);
          }
        } catch {
          // Rendering failures are swallowed; the receipt stands.
        }
      }
      const result = { target, baseUrl, ...agent.receipt, agent };
      rememberAgentTrace(result);
      return result;
    }
    const receipt = await postChatCompletion(baseUrl, target, request, {
      timeoutMs: config.timeoutMs,
      traceMessage: previousAgentTrace,
      env: targetEnvFor(target, config),
    });
    // The session closes with the answer as a spaced speech block and the
    // verdict footer, even when the request threw.
    try {
      for (const line of renderer.spacedSpeech(responseText(receipt.body))) {
        note(line);
      }
      const detail = receipt.error
        ? `receipt error: ${receipt.error}`
        : `status ${receipt.status}`;
      closeSession(target, receipt.ok === true, detail);
    } catch {
      // Rendering failures are swallowed; the receipt stands.
    }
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
  for (const [index, result] of settled.entries()) {
    if (result.status === 'rejected') {
      failures += 1;
      const failure = result.reason.message;
      // A rejected target's session never streamed live, so it is rendered
      // exactly once here as a failed session block: the failed footer plus a
      // bar-prefixed note carrying the failure text, preceded by an empty bar
      // separator line when a session came before it.
      separateSessions();
      closeSession(config.targets[index], false, failure);
      note(renderer.noteLine('error', failure));
      continue;
    }
    const receipt = result.value;
    const { target, baseUrl } = receipt;
    try {
      const targetDir = path.join(taskDir, target);
      fs.mkdirSync(targetDir, { recursive: true });
      const logPath = path.join(targetDir, `${stamp}.log`);
      const logText = agentLog({
        receipt,
        agent: receipt.agent ?? null,
        startedAt,
        taskName,
        request,
        baseUrl,
      });
      publishNewFile(logPath, `${logText}\n`);
      results.push({
        target,
        ok: receipt.ok,
        logPath,
        status: receipt.status ?? null,
        error: receipt.error,
        text: responseText(receipt.body),
        ranAsAgent: Boolean(receipt.agent),
        settled: receipt.agent?.settled ?? false,
        executed: receipt.agent?.executed ?? [],
        progress: receipt.agent?.progress ?? null,
      });
    } catch (error) {
      note(renderer.noteLine('error', error.message));
    }
  }

  // Corrector semantics: targets run in configured order and the last agent
  // target is the final authority. Its verdict reflects actual work — the
  // same rule as the session footer: succeeded requires at least one
  // successful tool call, and a session that settles with speech but zero
  // tool calls is failed with the no tool calls note, so the final verdict
  // never claims success for a failed-only or no-work session. Exploratory
  // and earlier-target failures are dataset backlog, not command failures.
  // With no agent target, the established contract holds: only rejected
  // targets or failed tool calls fail the command.
  const authority = [...results].reverse().find((result) => result.ranAsAgent);
  const executed = results.flatMap((result) => result.executed ?? []);
  const authorityVerdict = authority
    ? agentVerdict(
        authority.ok && authority.settled === true,
        authority.progress,
        null
      ).verdict
    : 'failed';
  const succeeded = authority
    ? authorityVerdict === 'succeeded'
    : failures === 0 && executed.every((entry) => entry.ok);

  // Console rendering: a final summary block closes the timeline after all
  // sessions — bar-prefixed metadata lines for the final verdict, total tool
  // calls with ok and failed counts, the logged targets and the final
  // authority with its verdict (folded in from the CLI so nothing is
  // re-printed: the mode is the single source of console rendering), and the
  // log directory path. Rendering only — receipts and log files are untouched.
  const okCalls = executed.filter((entry) => entry.ok).length;
  for (const line of renderer.summary({
    verdict: succeeded ? 'succeeded' : 'failed',
    total: executed.length,
    ok: okCalls,
    failed: executed.length - okCalls,
    logged: results.map((result) => result.target).join(', '),
    authority: authority ? `${authority.target} (${authorityVerdict})` : null,
    logDir,
  })) {
    note(line);
  }

  // End-of-output self-sufficiency: the final authority answer is the very
  // last spaced speech block, so reading only the end gives the complete
  // answer. It is drawn only when the session has not already streamed it
  // (a non-agent or missing authority) — otherwise the block would appear
  // twice, once in the session and once at the end.
  const finalAnswer = authority?.text ? authority.text.trim() : '';
  if (finalAnswer && !authority?.ranAsAgent) {
    note(renderer.separator());
    for (const line of renderer.spacedSpeech(finalAnswer)) {
      note(line);
    }
  }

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
  DEFAULT_AGENT_TIME_BUDGET_MS,
  SLUG_BYTE_LIMIT,
  slugTruncated,
  TRUNCATION_MARKER,
  claimTaskDir,
  executeToolCall,
  fileStamp,
  publishNewFile,
  parseToolCallArguments,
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
  timestamp,
};
