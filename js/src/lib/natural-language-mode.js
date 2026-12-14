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
  SLUG_BYTE_LIMIT,
  TRUNCATION_MARKER,
  slugifyRequest,
  slugTruncated,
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
  postChatCompletion,
  postChatMessages,
} from './natural-language-chat.js';
import {
  handoffMessage,
  reasoningTextOf,
  THINKING_FIELDS,
} from './natural-language-trace.js';
// Task-folder storage lives in the sibling module (line budget).
import {
  agentLog,
  claimTaskDir,
  fileStamp,
  publishNewFile,
  resolveLogDir,
  timestamp,
} from './natural-language-store.js';

// Agentic execution bounds: bounded by the wall-clock budget and command cap.
const DEFAULT_COMMAND_TIMEOUT_MS = 60000;
const MAX_TOOL_OUTPUT_BYTES = 256 * 1024;

// Tool set advertised to agent targets (names match Formal AI's table).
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
      name: 'edit',
      description:
        'Replace the literal text old_string with new_string in one file: old_string must occur exactly once unless replace_all is true, and nothing else in the file changes.',
      parameters: {
        type: 'object',
        properties: {
          path: { type: 'string', description: 'File path.' },
          old_string: {
            type: 'string',
            description: 'Literal text to replace.',
          },
          new_string: {
            type: 'string',
            description: 'Literal replacement text.',
          },
          replace_all: {
            type: 'boolean',
            description:
              'Replace every occurrence instead of requiring exactly one match.',
          },
        },
        required: ['path', 'old_string', 'new_string'],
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

// Tool-name aliases so a renaming planner still lands on the right executor.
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
const EDIT_TOOL_NAMES = new Set([
  'edit',
  'edit_file',
  'str_replace_editor',
  'str_replace',
  'apply_patch',
  'Edit',
  'patch',
  'replace',
]);

// Endpoint URL for a target (formal-ai / qwen), or null.
function targetBaseUrl(target, config) {
  if (target === 'formal-ai') {
    return config.formalAiBaseUrl;
  }
  if (target === 'qwen') {
    return config.qwenBaseUrl;
  }
  return null;
}

// Continuation nudge after a tool round: formal-ai's planner matches its seeded
// `agentic_continuation` cue as a whole message and restores the task from
// history, so it gets the bare cue; other targets get the task restated so the
// work to continue is unambiguous.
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

// Display text for a target response: the chat message content when the body is
// an OpenAI-shaped JSON reply, otherwise the raw body text.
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

// Parse a tool call's JSON arguments, tolerating malformed input.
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

// Clamp tool output to the log-friendly byte cap, marking the cut.
function clampToolOutput(text) {
  const buffer = Buffer.from(String(text ?? ''), 'utf8');
  if (buffer.length <= MAX_TOOL_OUTPUT_BYTES) {
    return buffer.toString('utf8');
  }
  const head = buffer.subarray(0, MAX_TOOL_OUTPUT_BYTES).toString('utf8');
  return `${head}\n[truncated at ${MAX_TOOL_OUTPUT_BYTES} bytes]`;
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
  if (EDIT_TOOL_NAMES.has(name.toLowerCase())) {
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
// and continue until the target stops planning or the wall-clock budget
// elapses. Options: {timeoutMs, commandTimeoutMs, timeBudgetMs, cwd, note,
// renderer, traceMessage, env}. Returns {receipt, rounds, executed, settled,
// progress}.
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
  // Spine invariant (docs/output-guidelines.md).
  const note = spineGuardedNote(rawNote);
  const messages = [];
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
    // Logged once at the top of the per-target log (full trace recoverable).
    systemMessages: messages.filter((entry) => entry.role === 'system'),
    finalReasoning: reasoningTextOf(assistantMessageOf(receipt?.body)),
  };
}

// Experimental summarization chaining (config.summarize): formal-ai summarizes
// the combined run record, then qwen produces the final summary. Plain chat
// completions, no tools.
const SUMMARY_INSTRUCTION =
  'Summarize the run record of this task. When the task expected a full ' +
  'reading of content, the summary reproduces that content completely. ' +
  'Summarize away the executed commands and tool noise. Keep the result ' +
  'short.';

// Build the combined run record: per target, the final answer, the executed
// tool calls with ok/failed status, and the failure text.
function buildRunRecord(results, rejected) {
  const sections = results.map((result) => {
    const calls = (result.executed ?? [])
      .map((call) => `- ${call.name} [${call.ok ? 'ok' : 'failed'}]`)
      .join('\n');
    const failure = result.error ? `failure: ${result.error}\n` : '';
    return [
      `### ${result.target}`,
      `status: ${result.ok ? 'ok' : 'failed'}`,
      failure.trim(),
      `final answer:\n${result.text?.trim() || '(no output)'}`,
      `executed tool calls:\n${calls || '(none)'}`,
    ]
      .filter(Boolean)
      .join('\n');
  });
  for (const entry of rejected) {
    sections.push(
      `### ${entry.target}\nstatus: failed\nfailure: ${entry.failure}`
    );
  }
  return sections.join('\n\n');
}

// One plain chat-completions summarization request, tolerating failure;
// returns {ok, text, error}.
async function askForSummary(baseUrl, target, prompt, options) {
  try {
    const receipt = await postChatCompletion(baseUrl, target, prompt, options);
    if (receipt.ok) {
      return { ok: true, text: responseText(receipt.body), error: null };
    }
    const error = receipt.error || `status ${receipt.status}`;
    return { ok: false, text: '', error };
  } catch (error) {
    return { ok: false, text: '', error: error.message };
  }
}

// The experimental summarization chain: formal-ai summarizes the combined
// record (failure tolerated), then qwen gives the final summary from the
// formal-ai output, the qwen output, and the formal-ai summary when it
// succeeded. Prints only the final summary, then the full log location, and
// writes a convergence marker (did qwen add or change anything?).
async function runSummarizationChain({
  config,
  request,
  results,
  rejected,
  taskDir,
  stamp,
  renderer,
  note,
}) {
  const record = buildRunRecord(results, rejected);
  const norm = (text) =>
    String(text ?? '')
      .replace(/\s+/g, ' ')
      .trim();
  const answerOf = (name) =>
    results.find((entry) => entry.target === name)?.text?.trim() ?? '';
  // Step 1: formal-ai summarizes the combined record; failure is tolerated.
  const formalBaseUrl = targetBaseUrl('formal-ai', config);
  const formalPrompt = `${SUMMARY_INSTRUCTION}\n\nRun record:\n\n${record}`;
  const formalSummary = formalBaseUrl
    ? await askForSummary(formalBaseUrl, 'formal-ai', formalPrompt, {
        timeoutMs: config.timeoutMs,
        env: targetEnvFor('formal-ai', config),
      })
    : { ok: false, text: '', error: 'endpoint not configured' };
  // Step 2: qwen produces the final summary; no tools on either step.
  const qwenPrompt = [
    SUMMARY_INSTRUCTION,
    `Task: ${request}`,
    `Formal AI output:\n${answerOf('formal-ai') || '(no output)'}`,
    `Qwen output:\n${answerOf('qwen') || '(no output)'}`,
    ...(formalSummary.ok ? [`Formal AI summary:\n${formalSummary.text}`] : []),
  ].join('\n\n');
  const qwenBaseUrl = targetBaseUrl('qwen', config);
  const qwenSummary = qwenBaseUrl
    ? await askForSummary(qwenBaseUrl, 'qwen', qwenPrompt, {
        timeoutMs: config.timeoutMs,
        env: targetEnvFor('qwen', config),
      })
    : { ok: false, text: '', error: 'endpoint not configured' };
  // Convergence: when qwen changed nothing, formal-ai converged for this task.
  const qwenChanged = norm(qwenSummary.text) !== norm(formalSummary.text);
  const marker = {
    timestamp: timestamp(),
    formalSummaryOk: formalSummary.ok,
    formalSummaryError: formalSummary.error,
    qwenSummaryOk: qwenSummary.ok,
    qwenSummaryError: qwenSummary.error,
    qwenChangedFormalSummary: qwenChanged,
    converged: formalSummary.ok && qwenSummary.ok && !qwenChanged,
  };
  try {
    publishNewFile(
      path.join(taskDir, `${stamp}.summary-convergence.json`),
      `${JSON.stringify(marker, null, 2)}\n`
    );
  } catch {
    // The marker is best-effort; the summary still prints.
  }
  // CLI: only the final summary, then always the full log location.
  const finalSummary = qwenSummary.ok ? qwenSummary.text : formalSummary.text;
  if (finalSummary.trim() !== '') {
    for (const line of renderer.spacedSpeech(finalSummary)) {
      note(line);
    }
  }
  note(renderer.noteLine('task', taskDir));
  for (const result of results) {
    note(renderer.noteLine('log', `${result.target}: ${result.logPath}`));
  }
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
  const streamNote = summarizeEnabled ? () => {} : note;
  const startedAt = timestamp();
  const stamp = `${fileStamp()}-${randomUUID()}`;
  const agentTargets = Array.isArray(config.agentTargets)
    ? config.agentTargets
    : DEFAULT_AGENT_TARGETS;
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
  const separateSessions = () => {
    if (sessionBlocks > 0) {
      for (const line of renderer.handoffSeparator()) {
        streamNote(line);
      }
    }
    sessionBlocks += 1;
  };
  const closeSession = (target, ok, detail) => {
    for (const line of renderer.footer(target, ok, detail)) {
      streamNote(line);
    }
  };
  const openSession = (target, detail) => {
    for (const line of sessionHeaderLines(target, detail)) {
      streamNote(line);
    }
    // No separator line is drawn after the header.
  };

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
          cwd,
          note: streamNote,
          renderer,
          traceMessage: previousAgentTrace,
          env: targetEnvFor(target, config),
        });
      } finally {
        // Rendering never changes the receipt.
        try {
          const receipt = agent?.receipt;
          if (receipt?.error) {
            closeSession(target, false, `receipt error: ${receipt.error}`);
          } else {
            // The final speech is never dropped.
            for (const line of renderer.spacedSpeech(
              responseText(receipt?.body)
            )) {
              streamNote(line);
            }
            const detail =
              agent?.settled === true
                ? `settled after ${agent.rounds?.length ?? 0} round(s)`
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
      for (const line of renderer.spacedSpeech(responseText(receipt.body))) {
        streamNote(line);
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
    // Sequential is the default: each target answers in order.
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

  if (summarizeEnabled) {
    // Summarize the combined record; print only the summary and log paths.
    await runSummarizationChain({
      config,
      request,
      results,
      rejected: rejectedTargets,
      taskDir,
      stamp,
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

export {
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
  renderAgentTranscript,
  resolveLogDir,
  responseText,
  runAgentTarget,
  runNaturalLanguageMode,
  slugifyRequest,
  targetBaseUrl,
  timestamp,
};
