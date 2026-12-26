/**
 * Natural-language-mode execution for start-command (issue #284).
 *
 * The task is passed to the configured targets (formal-ai and/or qwen), saving
 * one log per target into a per-task folder named from the task; each target is
 * called through its OpenAI-compatible chat completions endpoint when
 * configured. The mode is the single source of console rendering: it streams
 * every session, the summary block and the final authority answer. With
 * `config.summarize` (experimental) streaming and the summary block are
 * silenced and a two-step summarization chain (formal-ai, then qwen; plain chat
 * completions, no tools) prints only its final summary plus the log locations.
 *
 * Agent targets receive the task with the agentic tool set advertised; each
 * planned call is executed here (shell, file read, file write) and fed back
 * until the target stops planning. Agent targets are opt-in (`agentTargets` /
 * START_NL_AGENT_TARGETS); every round is logged byte-exact for the record.
 */

import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { defaultShellQuotingStyle } from './shell-utils.js';

import {
  DEFAULT_TIMEOUT_MS,
  DEFAULT_AGENT_TARGETS,
  DEFAULT_AGENT_TIME_BUDGET_MS,
  DEFAULT_MAX_ROUNDS,
  DEFAULT_AGENT_CONTEXT_BUDGET,
  SLUG_BYTE_LIMIT,
  TRUNCATION_MARKER,
  agentSystemPromptFor,
  slugifyRequest,
  slugTruncated,
  targetBaseUrl,
  targetEnvFor,
} from './natural-language-config.js';
// Rendering helpers live in the sibling module (line budget).
import {
  agentVerdict,
  createRenderers,
  renderAgentTranscript,
  sessionHeaderLines,
  spineGuardedNote,
} from './natural-language-console.js';
// Chat-completions and trace handoff helpers live in sibling modules.
import {
  continuationNudge,
  parseToolCallArguments,
  postChatCompletion,
  postChatMessages,
  responseText,
} from './natural-language-chat.js';
import {
  completedTools,
  dispatchAgentRound,
  runAgentProcess,
  effectiveContextBudget,
  opencodeConfigPath,
  readOpenCodeModelLimits,
  resolveAgentCommander,
} from './natural-language-agent-commander.js';
import {
  SUMMARY_INSTRUCTION,
  buildRunRecord,
  createStreamLog,
  planSummaryParts,
  renderSummaryLines,
  runSummarizationChain,
  splitIntoParts,
  stripMarkdown,
  summarizeContent,
} from './natural-language-summary.js';
import {
  handoffMessage,
  reasoningTextOf,
  THINKING_FIELDS,
} from './natural-language-trace.js';
// Request-context bounding lives in the sibling module (line budget).
import {
  PRUNED_TOOL_RESULT,
  agentContextBudgetFor,
  boundAgentMessages,
  contextCharacters,
} from './natural-language-context.js';
// Task-folder storage lives in the sibling module (line budget).
import {
  accumulateTaskFolder,
  agentLog,
  claimTaskDir,
  fileStamp,
  publishNewFile,
  resolveDatasetDir,
  resolveLogDir,
  timestamp,
} from './natural-language-store.js';

const DEFAULT_COMMAND_TIMEOUT_MS = 60000;
const MAX_TOOL_OUTPUT_BYTES = 256 * 1024;

// Tool set advertised to agent targets (names match Formal AI's table); every entry is the same OpenAI function-tool envelope.
const toolSpec = (name, description, properties, required) => ({
  type: 'function',
  function: {
    name,
    description,
    parameters: { type: 'object', properties, required },
  },
});
const filePathProp = { type: 'string', description: 'File path.' };
const fileContentProp = { type: 'string', description: 'Full file content.' };
const AGENT_TOOLS = Object.freeze([
  toolSpec(
    'read_file',
    'Read a file from the working directory and return its content.',
    { path: filePathProp },
    ['path']
  ),
  toolSpec(
    'edit',
    'Replace the literal text old_string with new_string in one file: old_string must occur exactly once unless replace_all is true, and nothing else in the file changes.',
    {
      path: filePathProp,
      old_string: { type: 'string', description: 'Literal text to replace.' },
      new_string: { type: 'string', description: 'Literal replacement text.' },
      replace_all: {
        type: 'boolean',
        description:
          'Replace every occurrence instead of requiring exactly one match.',
      },
    },
    ['path', 'old_string', 'new_string']
  ),
  toolSpec(
    'write_file',
    'Write content to a file in the working directory, creating parent directories.',
    { path: filePathProp, content: fileContentProp },
    ['path', 'content']
  ),
  toolSpec(
    'run_shell_command',
    'Run a shell command in the working directory and return its stdout, stderr and exit code.',
    { command: { type: 'string', description: 'The shell command.' } },
    ['command']
  ),
]);

// Tool-name aliases so a renaming planner still lands on the right executor.
const aliasSet = (names) => new Set(names.split(' '));
const SHELL_TOOL_NAMES = aliasSet(
  'run_shell_command shell bash exec_command run_command run_terminal_command computer_use code_interpreter'
);
const READ_TOOL_NAMES = aliasSet(
  'read_file read view_file open_file openFile read_local_file file_read'
);
const WRITE_TOOL_NAMES = new Set(['write_file', 'write', 'create_file']);
const EDIT_TOOL_NAMES = aliasSet(
  'edit edit_file str_replace_editor str_replace apply_patch Edit patch replace'
);

// Clamp tool output to the log-friendly byte cap, marking the cut.
function clampToolOutput(text) {
  const buffer = Buffer.from(String(text ?? ''), 'utf8');
  if (buffer.length <= MAX_TOOL_OUTPUT_BYTES) {
    return buffer.toString('utf8');
  }
  const head = buffer.subarray(0, MAX_TOOL_OUTPUT_BYTES).toString('utf8');
  return `${head}\n[truncated at ${MAX_TOOL_OUTPUT_BYTES} bytes]`;
}

// First non-blank path argument across the planner's naming variants.
function pathArgOf(args) {
  const keys = ['path', 'filePath', 'file_path'].filter(
    (key) => typeof args[key] === 'string' && args[key].trim()
  );
  return keys.length ? args[keys[0]].trim() : '';
}

// Execute one planned tool call locally; the result text is fed back as the
// tool message (shell: a JSON receipt Formal AI's planner parses; file: the
// content or a JSON error receipt). Bounded by commandTimeoutMs.
async function executeToolCall(
  call,
  cwd,
  commandTimeoutMs = DEFAULT_COMMAND_TIMEOUT_MS,
  { agentCleanup, signal } = {}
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
    // Shell resolved per platform; the command is the whole argv, bounded.
    const isPowerShell = defaultShellQuotingStyle() === 'powershell';
    const result = await runAgentProcess(
      isPowerShell ? 'powershell' : '/bin/sh',
      isPowerShell
        ? ['-NoProfile', '-NonInteractive', '-Command', command]
        : ['-c', command],
      {
        cwd,
        timeoutMs: commandTimeoutMs,
        agentCleanup,
        signal,
        agentMaxOutputBytes: MAX_TOOL_OUTPUT_BYTES * 2,
      }
    );
    const { status: exitCode, timedOut } = result;
    const receipt = {
      exit_code: exitCode,
      stdout: clampToolOutput(result.stdout ?? ''),
    };
    // stderr only on failure: Formal AI treats non-empty stderr as an error.
    if (exitCode !== 0 || timedOut) {
      receipt.stderr = clampToolOutput(result.error || result.stderr || '');
    }
    if (timedOut) {
      receipt.timed_out = true;
      receipt.error = `command timed out after ${commandTimeoutMs}ms`;
    }
    return { ok: !timedOut && exitCode === 0, output: JSON.stringify(receipt) };
  }
  if (READ_TOOL_NAMES.has(name.toLowerCase())) {
    const rawPath = pathArgOf(args);
    const target = rawPath ? path.resolve(cwd, rawPath) : '';
    // One source_read shape shared by every outcome; spreads keep key order.
    const sourceRead = {
      path: rawPath,
      success: false,
      complete: false,
      format: 'raw',
    };
    if (!target) {
      return {
        ok: false,
        output: JSON.stringify({ error: 'missing path' }),
        sourceRead: { ...sourceRead, error: 'missing path' },
      };
    }
    try {
      // Structured success receipt plus source_read metadata.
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
        sourceRead: { ...sourceRead, success: true, complete: true },
      };
    } catch (error) {
      return {
        ok: false,
        output: JSON.stringify({ error: error.message, path: rawPath }),
        sourceRead: {
          ...sourceRead,
          error_code: error.code === 'ENOENT' ? 'ENOENT' : null,
          error: error.message,
        },
      };
    }
  }
  if (EDIT_TOOL_NAMES.has(name.toLowerCase())) {
    const rawPath = pathArgOf(args);
    const target = rawPath ? path.resolve(cwd, rawPath) : '';
    if (!target) {
      return { ok: false, output: JSON.stringify({ error: 'missing path' }) };
    }
    if (
      typeof args.old_string !== 'string' ||
      typeof args.new_string !== 'string'
    ) {
      return {
        ok: false,
        output: JSON.stringify({
          error: 'old_string and new_string must be strings',
          path: rawPath,
        }),
      };
    }
    const replaceAll = args.replace_all === true;
    try {
      // Literal replacement: replace_all swaps every occurrence; otherwise
      // exactly one match is required and zero or several matches are errors.
      const content = fs.readFileSync(target, 'utf8');
      if (replaceAll) {
        const parts = content.split(args.old_string);
        const replacements = parts.length - 1;
        if (replacements === 0) {
          return {
            ok: false,
            output: JSON.stringify({
              error: 'no occurrence of old_string',
              path: rawPath,
            }),
          };
        }
        const updated = parts.join(args.new_string);
        fs.writeFileSync(target, updated, 'utf8');
        return {
          ok: true,
          output: JSON.stringify({ ok: true, path: rawPath, replacements }),
        };
      }
      const index = content.indexOf(args.old_string);
      if (index === -1) {
        return {
          ok: false,
          output: JSON.stringify({
            error: 'no occurrence of old_string',
            path: rawPath,
          }),
        };
      }
      if (content.indexOf(args.old_string, index + 1) !== -1) {
        return {
          ok: false,
          output: JSON.stringify({
            error: 'multiple occurrences of old_string',
            path: rawPath,
          }),
        };
      }
      const updated =
        content.slice(0, index) +
        args.new_string +
        content.slice(index + args.old_string.length);
      fs.writeFileSync(target, updated, 'utf8');
      return {
        ok: true,
        output: JSON.stringify({ ok: true, path: rawPath, replacements: 1 }),
      };
    } catch (error) {
      return {
        ok: false,
        output: JSON.stringify({ error: error.message, path: rawPath }),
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

// The first choice's assistant message from a chat-completions body, or null.
function assistantMessageOf(body) {
  try {
    const parsed = JSON.parse(body);
    const message = parsed?.choices?.[0]?.message;
    return message !== null && typeof message === 'object' ? message : null;
  } catch {
    return null;
  }
}

// Retain complete round records until settlement or a time, round or history limit.
async function runAgentTarget(baseUrl, target, request, options = {}) {
  const {
    timeoutMs = DEFAULT_TIMEOUT_MS,
    commandTimeoutMs = DEFAULT_COMMAND_TIMEOUT_MS,
    timeBudgetMs = DEFAULT_AGENT_TIME_BUDGET_MS,
    maxRounds = DEFAULT_MAX_ROUNDS,
    cwd = process.cwd(),
    note: rawNote = () => {},
    renderer = createRenderers({}),
    traceMessage: trace = null,
    env = null,
    systemPrompt: rawSystemPrompt = '',
    contextBudget: rawBudget = DEFAULT_AGENT_CONTEXT_BUDGET,
    agentCommander: commanderOption,
    modelLimits: limitsOption,
  } = options;
  const commander =
    typeof commanderOption === 'string'
      ? resolveAgentCommander(commanderOption)
      : (commanderOption ?? resolveAgentCommander());
  const modelLimits = limitsOption ?? readOpenCodeModelLimits();
  // Never exceed the connected model's window (qwen bounded, formal-ai not).
  const contextBudget = effectiveContextBudget(target, rawBudget, modelLimits);
  // Spine invariant (docs/output-guidelines.md).
  const note = spineGuardedNote(rawNote);
  const messages = [];
  if (typeof rawSystemPrompt === 'string' && rawSystemPrompt !== '') {
    messages.push({ role: 'system', content: rawSystemPrompt });
  }
  if (trace) {
    messages.push(trace);
  }
  messages.push({ role: 'user', content: request });
  const rounds = [];
  const executed = [];
  // Per-target progress counts plus the final speech (verdict input).
  let okCalls = 0;
  let failedCalls = 0;
  let finalSpeech = '';
  // The loop always runs at least once and assigns receipt before it is read.
  let receipt;
  // Settled: ok receipt with no tool calls; else unsettled.
  let settled = false;
  let stopReason = null;
  const startedAt = Date.now();
  let roundNumber = 0;
  let historyBytes = 0;
  for (;;) {
    roundNumber += 1;
    const requestMessages = boundAgentMessages(messages, contextBudget);
    receipt = await dispatchAgentRound(
      commander,
      postChatMessages,
      baseUrl,
      target,
      requestMessages,
      {
        timeoutMs,
        tools: AGENT_TOOLS,
        toolChoice: 'auto',
        env,
        cwd,
        agentCommanderProtocol: options.agentCommanderProtocol,
        agentCleanup: options.agentCleanup,
        agentMaxOutputBytes: options.agentMaxOutputBytes,
        signal: options.signal,
      }
    );
    const message = receipt.ok ? assistantMessageOf(receipt.body) : null;
    const calls = Array.isArray(message?.tool_calls) ? message.tool_calls : [];
    const historical = receipt.native ? completedTools(receipt.body) : null;
    const round = {
      round: roundNumber,
      request: { messages: requestMessages.map((entry) => ({ ...entry })) },
      receipt,
      // The model's thinking for this round, never lost from the log.
      reasoning: reasoningTextOf(message),
      toolCalls: calls.map((call) => ({
        id: call?.id ?? null,
        name: call?.function?.name ?? null,
        arguments: call?.function?.arguments ?? null,
      })),
      toolResults: [],
    };
    rounds.push(round);
    // A failed round receipt is narrated before breaking: marker plus text.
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
      // No-output marker inside the spine (new spec, part 2).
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
    // The thinking trace rides back under the target's reasoning field.
    for (const field of THINKING_FIELDS) {
      if (message[field] !== undefined) {
        assistantMessage[field] = message[field];
      }
    }
    messages.push(assistantMessage);
    // Intermediate speech sits inside the spine (new spec, part 1).
    for (const line of historical ? [] : renderer.spacedSpeech(speech)) {
      note(line);
    }
    for (const call of calls) {
      const name = call?.function?.name ?? 'unknown';
      const args = call?.function?.arguments ?? null;
      const result = historical
        ? historical(call.id)
        : await executeToolCall(call, cwd, commandTimeoutMs, options);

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
      // Read results carry source_read metadata; failures are is_error.
      if (result.sourceRead) {
        toolMessage.source_read = result.sourceRead;
        if (!result.ok) {
          toolMessage.is_error = true;
        }
      }
      messages.push(toolMessage);
    }
    if (historical) {
      settled = true;
      finalSpeech = speech;
      break;
    }
    historyBytes += Buffer.byteLength(JSON.stringify(round));
    if (historyBytes >= (options.agentHistoryBytes ?? 32 * 1024 * 1024)) {
      stopReason = 'history-budget';
      break;
    }
    // Keep planning until the task is done; continuationNudge fits each target.
    if (Date.now() - startedAt >= timeBudgetMs) {
      stopReason = 'time-budget';
      break;
    }
    // Optional hard round cap: null (default) means unlimited, so the loop
    // relies on the target settling and auto-compaction to bound growth.
    if (Number.isFinite(maxRounds) && roundNumber >= maxRounds) {
      stopReason = 'round-cap';
      break;
    }
    messages.push({
      role: 'user',
      content: continuationNudge(target, request),
    });
  }
  const delegated = receipt?.delegated === true;
  return {
    receipt,
    rounds,
    executed,
    settled,
    stopReason,
    maxRounds,
    progress: { okCalls, failedCalls, speech: finalSpeech, delegated },
    // Logged once at the top of the per-target log (full trace recoverable).
    systemMessages: messages.filter((entry) => entry.role === 'system'),
    finalReasoning: reasoningTextOf(assistantMessageOf(receipt?.body)),
  };
}

// Run natural-language mode for one task across the configured targets.
// Sequential (default) runs Formal AI first, then Qwen double-checks; parallel
// runs both at once when configured. Options: {request, config, cwd,
// handoffTrace, waitForCommand, note}. Returns {logDir, taskDir, taskName,
// reused, results, failures, authority, succeeded}.
async function runNaturalLanguageMode(options) {
  const {
    request,
    config,
    cwd = process.cwd(),
    waitForCommand,
    note: rawNote = () => {},
  } = options;
  const handoffTrace = options.handoffTrace ?? config.handoffTrace ?? false;
  // Renderer set selected from config (timelineStyle, embedJson).
  const renderer = createRenderers(config);
  // Spine invariant (docs/output-guidelines.md); the guard is idempotent.
  const note = spineGuardedNote(rawNote);
  const summarizeEnabled = config.summarize === true;
  // Buffer until the command releases the workspace, then stream to disk.
  const cliOutputLines = [];
  let cliOutputLog = null;
  const streamToCliLog = (line) => {
    if (cliOutputLog) {
      cliOutputLog.writeLine(String(line ?? ''));
      return;
    }
    cliOutputLines.push(String(line ?? ''));
  };
  const streamNote = (line) => {
    streamToCliLog(line);
    if (!summarizeEnabled) {
      note(line);
    }
  };
  const startedAt = timestamp();
  const stamp = `${fileStamp()}-${randomUUID()}`;
  const agentTargets = Array.isArray(config.agentTargets)
    ? config.agentTargets
    : DEFAULT_AGENT_TARGETS;
  const agentCommander =
    config.agentCommander?.available !== undefined
      ? config.agentCommander
      : resolveAgentCommander(config.agentCommander ?? process.env);
  const modelLimits = readOpenCodeModelLimits(
    config.opencodeConfigPath ?? opencodeConfigPath()
  );
  // Compact trace of the previous agent target, handed to the NEXT target.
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

  // Sessions stream live in configured order; summarize routes to streamNote.
  let sessionBlocks = 0;
  const announce = (lines) => {
    for (const line of lines) {
      streamNote(line);
    }
  };
  const separateSessions = () => {
    if (sessionBlocks > 0) {
      announce(renderer.handoffSeparator());
    }
    sessionBlocks += 1;
  };
  const closeSession = (target, ok, detail) =>
    announce(renderer.footer(target, ok, detail));
  // No separator line is drawn after the header.
  const openSession = (target, detail) =>
    announce(sessionHeaderLines(target, detail));

  const callTarget = async (target) => {
    const baseUrl = targetBaseUrl(target, config);
    // An unconfigured endpoint renders once as a failed session block.
    if (
      !baseUrl &&
      !(agentTargets.includes(target) && agentCommander.available)
    ) {
      const failure = 'endpoint not configured';
      separateSessions();
      // Header metadata then the failed footer; nothing ran.
      openSession(target, failure);
      closeSession(target, false, failure);
      return { target, baseUrl, ok: false, error: failure };
    }
    separateSessions();
    openSession(target, baseUrl || 'agent-commander');
    if (agentTargets.includes(target)) {
      // Agent targets execute with the agentic tool set; trace rides along.
      let agent;
      try {
        agent = await runAgentTarget(baseUrl, target, request, {
          timeoutMs: config.timeoutMs,
          timeBudgetMs: config.agentTimeBudgetMs,
          maxRounds: config.maxRounds,
          cwd,
          note: streamNote,
          renderer,
          traceMessage: previousAgentTrace,
          env: targetEnvFor(target, config),
          // The configured executing system prompt for this target (empty
          // when none is declared, keeping the plain request shape).
          systemPrompt: agentSystemPromptFor(target, 'executing', config),
          // Agent-commander routing and opencode model limits.
          contextBudget: agentContextBudgetFor(config),
          agentCommander,
          signal: options.signal,
          agentCleanup: config.agentCleanup,
          agentCommanderProtocol: config.agentCommanderProtocol,
          agentMaxOutputBytes: config.agentMaxOutputBytes,
          agentHistoryBytes: config.agentHistoryBytes,
          modelLimits,
        });
      } finally {
        // Rendering never changes the receipt.
        try {
          const receipt = agent?.receipt;
          if (receipt?.error) {
            closeSession(target, false, `receipt error: ${receipt.error}`);
          } else {
            // The final speech is never dropped.
            announce(renderer.spacedSpeech(responseText(receipt?.body)));
            const detail =
              agent?.settled === true
                ? `settled after ${agent.rounds?.length ?? 0} round(s)`
                : agent?.stopReason === 'round-cap'
                  ? `round cap of ${agent.maxRounds} reached without settling`
                  : agent?.stopReason === 'history-budget'
                    ? 'history budget reached without settling'
                    : 'time budget elapsed without settling';
            // The verdict reflects actual work (agentVerdict).
            const verdict = agentVerdict(
              receipt?.ok === true && agent?.settled === true,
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
      signal: options.signal,
    });
    // The session closes with the answer and the verdict footer.
    try {
      announce(renderer.spacedSpeech(responseText(receipt.body)));
      const detail = receipt.error
        ? `receipt error: ${receipt.error}`
        : `status ${receipt.status}`;
      closeSession(target, receipt.ok === true, detail);
    } catch {
      // Rendering failures are swallowed; the receipt stands.
    }
    return { target, baseUrl, ...receipt };
  };

  let settled = [];
  if (config.executionMode === 'parallel') {
    settled = await Promise.allSettled(config.targets.map(callTarget));
  } else {
    // Sequential is the default: each target answers in order.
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
  // The dataset folder (prDir): when configured and different from the local
  // collection folder, each run's task folder is also accumulated into it.
  const datasetDir = resolveDatasetDir(config, logDir, cwd);
  const {
    dir: taskDir,
    name: taskName,
    reused,
  } = claimTaskDir(logDir, request);
  const results = [];
  let failures = 0;
  let datasetTaskDir = null;
  let authority;
  let succeeded;
  cliOutputLog = createStreamLog(path.join(taskDir, `${stamp}.cli-output.log`));
  try {
    for (const line of cliOutputLines) {
      cliOutputLog.writeLine(line);
    }
    cliOutputLines.length = 0;

    const rejectedTargets = [];

    for (const [index, result] of settled.entries()) {
      if (result.status === 'rejected') {
        failures += 1;
        const failure = result.reason.message;
        // A rejected target renders once here as a failed session block.
        rejectedTargets.push({ target: config.targets[index], failure });
        separateSessions();
        closeSession(config.targets[index], false, failure);
        streamNote(renderer.noteLine('error', failure));
        continue;
      }
      const receipt = result.value;
      const { target, baseUrl } = receipt;
      try {
        const targetDir = path.join(taskDir, target);
        fs.mkdirSync(targetDir, { recursive: true });
        const logPath = path.join(targetDir, `${stamp}.log`);
        const targetLog = createStreamLog(logPath);
        try {
          targetLog.writeLine(
            agentLog({
              receipt,
              agent: receipt.agent ?? null,
              startedAt,
              taskName,
              request,
              baseUrl,
            })
          );
        } finally {
          targetLog.close();
        }
        results.push({
          target,
          ok: receipt.ok,
          logPath,
          status: receipt.status ?? null,
          error: receipt.error,
          text: responseText(receipt.body),
          ranAsAgent: Boolean(receipt.agent),
          settled: receipt.agent?.settled ?? false,
          stopReason: receipt.agent?.stopReason ?? null,
          maxRounds: receipt.agent?.maxRounds ?? null,
          executed: receipt.agent?.executed ?? [],
          progress: receipt.agent?.progress ?? null,
        });
      } catch (error) {
        failures += 1;
        streamNote(renderer.noteLine('error', error.message));
      }
    }

    // Corrector semantics: the last agent target is the final authority.
    authority = [...results].reverse().find((result) => result.ranAsAgent);
    const executed = results.flatMap((result) => result.executed ?? []);
    const authorityVerdict = authority
      ? agentVerdict(
          authority.ok && authority.settled === true,
          authority.progress,
          null
        ).verdict
      : 'failed';
    succeeded =
      failures === 0 &&
      (authority
        ? authorityVerdict === 'succeeded'
        : executed.every((entry) => entry.ok));

    if (summarizeEnabled) {
      // Reserve the final destination for the footer before writing summaries.
      if (datasetDir) {
        datasetTaskDir = claimTaskDir(datasetDir, request).dir;
      }
      // Layered summarization: formal-ai summarizes the full CLI output of both
      // task agents (captured completely above), qwen produces the final
      // summary from the task outputs plus the first summary; print the final
      // summary and exactly one command-added line: the log folder path.
      await runSummarizationChain({
        config,
        request,
        results,
        rejected: rejectedTargets,
        taskDir,
        stamp,
        datasetTaskDir,
        cliOutput: cliOutputLog,
        cliOutputPath: cliOutputLog.path,
        renderer,
        note,
      });
    } else {
      // Console rendering: the summary block closes the timeline. Rendering only.
      const okCalls = executed.filter((entry) => entry.ok).length;
      for (const line of renderer.summary({
        verdict: succeeded ? 'succeeded' : 'failed',
        total: executed.length,
        ok: okCalls,
        failed: executed.length - okCalls,
        logged: results.map((result) => result.target).join(', '),
        authority: authority
          ? `${authority.target} (${authorityVerdict})`
          : null,
        logDir,
      })) {
        streamNote(line);
      }
      // The final answer is printed only when the session did not stream it.
      const finalAnswer = authority?.text ? authority.text.trim() : '';
      if (finalAnswer && !authority?.ranAsAgent) {
        streamNote(renderer.separator());
        for (const line of renderer.spacedSpeech(finalAnswer)) {
          streamNote(line);
        }
      }
    }
  } finally {
    cliOutputLog.close();
  }
  // Copy once, after the last write to the transcript.
  if (datasetDir) {
    datasetTaskDir = accumulateTaskFolder(datasetDir, taskDir, request, stamp);
  }

  return {
    logDir,
    taskDir,
    taskName,
    datasetDir,
    datasetTaskDir,
    reused,
    results,
    failures,
    authority: authority?.target ?? null,
    succeeded,
  };
}

export {
  AGENT_TOOLS,
  DEFAULT_AGENT_TIME_BUDGET_MS,
  DEFAULT_AGENT_CONTEXT_BUDGET,
  SLUG_BYTE_LIMIT,
  SUMMARY_INSTRUCTION,
  slugTruncated,
  TRUNCATION_MARKER,
  agentContextBudgetFor,
  boundAgentMessages,
  buildRunRecord,
  contextCharacters,
  claimTaskDir,
  executeToolCall,
  fileStamp,
  publishNewFile,
  parseToolCallArguments,
  planSummaryParts,
  PRUNED_TOOL_RESULT,
  renderAgentTranscript,
  renderSummaryLines,
  resolveDatasetDir,
  resolveLogDir,
  responseText,
  runAgentTarget,
  runNaturalLanguageMode,
  slugifyRequest,
  splitIntoParts,
  stripMarkdown,
  summarizeContent,
  targetBaseUrl,
  timestamp,
};
