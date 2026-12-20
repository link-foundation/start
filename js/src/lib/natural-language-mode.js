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
import { spawnSync } from 'node:child_process';
// The host shell dialect (posix vs powershell) comes from the shared shell
// utilities so executor and start-command agree on the shell.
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
// Agent-commander routing and the opencode connected-model limits live in a
// sibling module: agent control routes through agent-commander when available,
// with direct HTTP only as the fallback.
import {
  dispatchAgentRound,
  effectiveContextBudget,
  opencodeConfigPath,
  readOpenCodeModelLimits,
  resolveAgentCommander,
} from './natural-language-agent-commander.js';
// The summarization chain lives in its sibling module (line budget). Its
// default algorithm is the recursive map-reduce summarization (summarizeContent),
// applied to both the formal-ai and qwen steps inside the chain.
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

// Agentic execution bounds: bounded by the wall-clock budget, the hard round
// cap and the command timeout.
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

// Endpoint URL for a target (formal-ai / qwen), or null: the shared resolver
// lives in the config module so the summarization chain resolves targets the
// same way.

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
    // Shell resolved per platform; the command is the whole argv, bounded.
    const isPowerShell = defaultShellQuotingStyle() === 'powershell';
    let result;
    try {
      // codeql[js/command-line-injection]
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
    // stderr only on failure: Formal AI treats non-empty stderr as an error.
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

// Run the agentic loop for one agent target: post the task with the tool set
// advertised, execute every planned tool call locally, feed the results back,
// and continue until the target stops planning or the wall-clock budget elapses.
// An optional hard round cap (`maxRounds`, default DEFAULT_MAX_ROUNDS = null =
// unlimited) bounds a runaway planner only when a finite value is configured;
// auto-compaction bounds context growth so a long task can continue.
// Options: {timeoutMs, commandTimeoutMs, timeBudgetMs, maxRounds, cwd, note,
// renderer, traceMessage, env, systemPrompt, contextBudget, agentCommander,
// modelLimits}. Agent control routes through agent-commander when available
// (resolved once and passed in, or resolved here); direct HTTP is only the
// fallback. Each round's budget is the configured `agentContextBudget`
// tightened to the target's opencode connected-model limit (qwen: context
// 172032 / input 147456 / output 49152; formal-ai is uncapped), so a long
// task never overflows the window. Returns {receipt, rounds, executed,
// settled, stopReason, maxRounds, progress}.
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
  const commander = commanderOption ?? resolveAgentCommander();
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
  // Why the loop stopped without settling: 'time-budget', 'round-cap' or null.
  let stopReason = null;
  const startedAt = Date.now();
  let roundNumber = 0;
  for (;;) {
    roundNumber += 1;
    // Bound the assembled request before it goes out: older tool results are
    // compacted and older reasoning dropped once the history grows past the
    // safe budget, so the request can never overflow the target's window. The
    // system message, the handoff trace and the task prompt always ride, and
    // the most recent rounds stay byte-exact.
    const requestMessages = boundAgentMessages(messages, contextBudget);
    // Agent control routes through agent-commander; direct HTTP is the
    // fallback when it is unavailable or the dispatch fails.
    receipt = await dispatchAgentRound(
      commander,
      postChatMessages,
      baseUrl,
      target,
      requestMessages,
      { timeoutMs, tools: AGENT_TOOLS, toolChoice: 'auto', env }
    );
    const message = receipt.ok ? assistantMessageOf(receipt.body) : null;
    const calls = Array.isArray(message?.tool_calls) ? message.tool_calls : [];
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
    for (const line of renderer.spacedSpeech(speech)) {
      note(line);
    }
    for (const call of calls) {
      const name = call?.function?.name ?? 'unknown';
      const args = call?.function?.arguments ?? null;
      const result = executeToolCall(call, cwd, commandTimeoutMs);
      // The command block breaks the spine, drawn as one piece (part 3).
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
    // Keep planning until the task is done; continuationNudge fits each target.
    if (Date.now() - startedAt >= timeBudgetMs) {
      stopReason = 'time-budget';
      break;
    }
    // Optional hard round cap: only enforced when a finite maxRounds is set.
    // By default maxRounds is null (unlimited), so the loop relies on the
    // target settling and auto-compaction to bound context growth.
    if (Number.isFinite(maxRounds) && roundNumber >= maxRounds) {
      stopReason = 'round-cap';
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
    stopReason,
    maxRounds,
    progress: { okCalls, failedCalls, speech: finalSpeech },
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
  // Experimental summarization chaining: when enabled, nothing prints while
  // targets execute; the summarization chain below replaces the summary print.
  const summarizeEnabled = config.summarize === true;
  // The full CLI output of the run is streamed to disk as it is produced
  // (complete, never a truncated excerpt, never buffered until the end): a
  // streaming CLI-output log is opened the moment the task log folder opens
  // and every line is flushed immediately, so the log holds the complete
  // output even when the run fails or is interrupted. Lines produced before
  // the folder opens are collected and flushed into the log as it opens.
  const cliOutputLines = [];
  let cliOutputLog = null;
  const streamToCliLog = (line) => {
    if (cliOutputLog) {
      cliOutputLog.writeLine(String(line ?? ''));
      return;
    }
    cliOutputLines.push(String(line ?? ''));
  };
  const streamNote = summarizeEnabled ? streamToCliLog : note;
  const startedAt = timestamp();
  const stamp = `${fileStamp()}-${randomUUID()}`;
  const agentTargets = Array.isArray(config.agentTargets)
    ? config.agentTargets
    : DEFAULT_AGENT_TARGETS;
  // Agent control routes through agent-commander (resolved once per run; the
  // direct-HTTP path is the fallback when unavailable). The connected model
  // limits come from the opencode global config
  // (~/.config/opencode/opencode.json): qwen respects its context window,
  // formal-ai stays essentially unlimited.
  const agentCommander = resolveAgentCommander(
    config.agentCommander ?? process.env
  );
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
    if (!baseUrl) {
      const failure = 'endpoint not configured';
      separateSessions();
      // Header metadata then the failed footer; nothing ran.
      openSession(target, failure);
      closeSession(target, false, failure);
      return { target, baseUrl, ok: false, error: failure };
    }
    separateSessions();
    openSession(target, baseUrl);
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
                  : 'time budget elapsed without settling';
            // The verdict reflects actual work (agentVerdict).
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
  // The CLI-output log opens here and stays open for the rest of the run:
  // every CLI-output line is flushed to disk as it arrives. The lines
  // collected before the folder opened are flushed into the log first, so no
  // content is lost to a failure later in the run.
  cliOutputLog = createStreamLog(path.join(taskDir, `${stamp}.cli-output.log`));
  for (const line of cliOutputLines) {
    cliOutputLog.writeLine(line);
  }
  cliOutputLines.length = 0;
  const results = [];
  const rejectedTargets = [];
  let failures = 0;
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
      // The log file is opened at the start of the stage and flushed line by
      // line as content arrives, so the log holds the partial session even
      // when the run fails or is interrupted.
      const targetLog = createStreamLog(logPath);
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
      targetLog.close();
      results.push({
        target,
        ok: receipt.ok,
        logPath,
        status: receipt.status ?? null,
        error: receipt.error,
        text: responseText(receipt.body),
        ranAsAgent: Boolean(receipt.agent),
        settled: receipt.agent?.settled ?? false,
        maxRounds: receipt.agent?.maxRounds ?? null,
        executed: receipt.agent?.executed ?? [],
        progress: receipt.agent?.progress ?? null,
      });
    } catch (error) {
      streamNote(renderer.noteLine('error', error.message));
    }
  }

  // Corrector semantics: the last agent target is the final authority.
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

  // Accumulate into the dataset folder while the local task folder keeps its
  // own copies; datasetDir is null when no prDir is configured.
  let datasetTaskDir = null;
  if (datasetDir) {
    datasetTaskDir = accumulateTaskFolder(datasetDir, taskDir, request);
  }

  if (summarizeEnabled) {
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
      authority: authority ? `${authority.target} (${authorityVerdict})` : null,
      logDir,
    })) {
      note(line);
    }
    // The final answer is printed only when the session did not stream it.
    const finalAnswer = authority?.text ? authority.text.trim() : '';
    if (finalAnswer && !authority?.ranAsAgent) {
      note(renderer.separator());
      for (const line of renderer.spacedSpeech(finalAnswer)) {
        note(line);
      }
    }
  }

  // Summarization wrote the summary logs, run record and convergence marker
  // after the pass above; re-accumulate (same request reuses the same folder).
  if (datasetDir) {
    datasetTaskDir = accumulateTaskFolder(datasetDir, taskDir, request);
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
